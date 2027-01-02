import { CompactTurnSteerDeferred } from "@pwragent/owner-core/thread-steer-submission-lifecycle";
import { transcriptMessageOrigin } from "@pwragent/shared/messaging-causal-context";
import { threadTurnError, turnFailureEntry } from "@pwragent/shared/turn-error";
import { redactUrlCredentials } from "@pwragent/shared/network-proxy";
import { markPlanSteps } from "@pwragent/shared/plan-step-stream";
import {
  CLAUDE_ALTERNATE_ENDPOINT_ENV_NAMES,
  mergeProviderCustomModels,
  type ProviderCustomModel,
} from "@pwragent/shared/provider-env-overlays";
import { isBlockedCapturedShellEnvironmentKey } from "@pwragent/owner-core/agent-setup-variables";
import { projectClaudeSessionThread } from "@pwragent/owner-core/claude-profile-storage";
import { ThreadStartNotAdmittedError } from "@pwragent/owner-core/thread-creation-lifecycle";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import type {
  getSessionInfo, getSessionMessages, getSubagentMessages, query, AccountInfo, McpServerStatus, Options, Query, SDKMessage,
  SDKResultMessage, SDKUserMessage, SlashCommand, UserPromptSubmitHookInput,
} from "@anthropic-ai/claude-agent-sdk";
import { loadClaudeAgentSdk } from "./claude-sdk";
import { AGENT_CLI_ENV } from "../child-process-env";
import type { OwnedAgentToolMcpRegistration } from "../agent-tools/agent-tool-mcp-server";
import { resolveHostSpawnEnv } from "../host-spawn-env";
import { hasInlineReasoningBodyText } from "@pwragent/shared/codex-protocol-items";
import { isClaudeAuthenticationFailure } from "@pwragent/shared/claude-authentication";
import { subAgentActivityChanges } from "@pwragent/shared/sub-agent-activity-lines";
import type {
  AgentEvent,
  AppServerCollaborationModeRequest,
  CodexMcpServerSummary,
  PreviewThreadRewindResponse,
  SteerTurnDelivery,
  ThreadRewindMode,
  ThreadRewindTarget,
} from "@pwragent/shared/contracts/agent";
import type {
  AppServerAvailableCommandSummary,
  AppServerBackendWake,
  AppServerBackgroundTask,
  AppServerPendingRequestNotification,
  AppServerReadThreadRequest,
  AppServerReviewContext,
  AppServerThreadActivityEntry,
  AppServerThreadEntry,
  AppServerThreadImagePart,
  AppServerThreadMessageEntry,
  AppServerThreadMessageOrigin,
  AppServerThreadMessagePart,
  AppServerThreadPlanEntry,
  AppServerThreadPlanStep,
  AppServerThreadReasoningEntry,
  AppServerThreadReplay,
  AppServerThreadTurnMetadata,
  AppServerThreadReviewEntry,
  AppServerThreadSummary,
  AppServerTurnInputItem,
  LinkedDirectorySummary,
  ThreadExecutionMode,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  BackendModelOption,
  BackendRateLimitSummary,
  BackendSummary,
} from "@pwragent/shared/contracts/backend";
import type { UsageLimitObservation } from "@pwragent/shared/contracts/usage-activity";
import { mintEntryCursorPagination, replayWithEntries } from "@pwragent/shared/thread-replay-paging";
import { isOverlayOwnedTranscriptEntry } from "../app-server/overlay-transcript-entries";
import { pageNormalizedReplay } from "../app-server/thread-replay-pagination";
import { getMainLogger } from "../log";
import { resolveActiveProfilePath } from "../profile";
import { toTranscriptImageProtocolUrl } from "../transcript-images";
import { withRetainedFilePaths } from "../app-server/retained-file-paths";
import { checkTailBounds, tailMaxItems, type TailRequest, type TailResult } from "@pwragent/owner-core/history-tail";
import { claudeMcpToolNames, claudeOutputSource, claudeResourceFiles, claudeResultFiles } from "./claude-output-files";
import { ClaudeSessionReaderError, type ClaudeSessionReader, type ClaudeSessionReads } from "./claude-session-reader";
import { buildClaudeSessionPrimer } from "./claude-session-primer";
import { CLAUDE_SETUP_INSTRUCTIONS, claudeEnvironment, inspectClaudeInstallation, isClaudeInstallationAvailable, isClaudeMachOExecutable, signInWithClaudeCode, signOutOfClaudeCode, supportsClaudeMcpInitialize, supportsClaudeThinkingDisplay, type ClaudeContextWindowPreference, type ClaudeInstallation } from "./claude-executable";
import { ClaudeGatewaySignInSession, claudeUserSettingsPath, normalizeClaudeGatewayUrl, restoreClaudeGatewaySettingFile, writeClaudeGatewaySetting, type ClaudeGatewaySpawn } from "./claude-gateway";
import type { ClaudeGatewayRequest, ClaudeGatewayResponse } from "@pwragent/shared/contracts/claude-gateway";
import {
  CLAUDE_EXIT_PLAN_TOOL, claudeAllowedTools, createClaudePermissionHandler, claudePermissionMode,
  threadExecutionModeForClaudePermission,
} from "./claude-permissions";
import { ClaudeChecklist, isClaudeChecklistPlan, isClaudeChecklistTool, type ChecklistTool, type ClaudeChecklistDelta, type ClaudeChecklistPlan } from "./claude-checklist";
import { createClaudeElicitationHandler } from "./claude-elicitation";
import { runClaudeExcerptQuery, type ClaudeExcerptRequest } from "./claude-excerpt-query";
import { applyClaudeDefaultContextWindow, claudeHarnessOptions, discoverClaudeModels, readClaudeCatalog, readClaudeMcpServerStatus, resolveClaudeWireModel } from "./claude-models";
import {
  CLAUDE_TERMINAL_COMMANDS_SEED,
  isClaudeCompactCommandAvailable,
} from "./claude-commands";
import {
  claudeCommandCatalog,
  claudeSkillFileCandidates,
  claudeSkillPrompt,
  findClaudeSkillFiles,
  type ClaudeCommandCatalog,
  type ClaudeSkillEvidence,
  type ClaudeSkillFile,
} from "./claude-skills";
import {
  CLAUDE_RESET_TOLERANCE_MS, canonicalClaudeRateLimit, claudeCreditsRenewTogether, claudeExtraUsage, claudeRateLimits,
  claudeStreamRateLimits, claudeTelemetry,
  claudeTurnUsage,
} from "./claude-usage";
import type { FactoryClaudeExtraUsage } from "@pwragent/shared/factory-budget";
import { PlanLimitStore } from "../app-server/plan-limit-store";
import { claudeCommandActivity, groupClaudeActivities } from "./claude-activity";
import { ClaudeTurnReasoningTracker, type ClaudeReasoningMutation } from "./claude-reasoning";
import { claudeSubAgentTranscriptEntries } from "./claude-subagent-transcript";
import { claudeForkCut, type ClaudeForkBoundary } from "./claude-fork-boundary";
import { backUpRewindFiles, recordRewoundFiles, restoreRewindFiles } from "./claude-rewind-backup";
import { ClaudeSessionStore, type ClaudeSession } from "./claude-session-store";
import { ClaudeSessionWakeTracker, claudeSessionWakeHooks } from "./claude-session-wakes";
import { claudeTokenMiserHooks } from "./claude-token-miser-hooks";
import { claudeSelfStartedTurn, claudeSelfStartedTurnHooks, type ClaudeSelfStartedTurn } from "./claude-self-started-turns";
import {
  ClaudeTaskTracker, claudeTaskRow, isClaudeSubAgentTask, type ClaudeSubAgentCard,
} from "./claude-tasks";
import {
  CLAUDE_ARTIFACT_TOOLS, CLAUDE_TODO_TOOL, claudeArtifactAction, claudeArtifactResult, claudeArtifactShowsOutput,
  claudeFileDiff, claudeShellCommand, claudeTodoSteps, claudeToolCallArguments, claudeToolCallDetail, claudeToolDetail,
  claudeToolResultContent, claudeTurnDiff,
} from "./claude-tool-activity";
import { normalizeClaudeTitle, requestClaudeTitle, type ClaudeTitleQuery } from "./claude-titles";
import {
  CLAUDE_REPORT_FINDINGS_TOOL, claudeReportFindingsHooks, claudeReviewOutput, isClaudeOutcomeReport, matchClaudeFindingOutcomes,
  claudeCodeReviewReadsWorkingTree, parseClaudeCodeReviewPullRequests, parseClaudeFindingsReport,
  type ClaudeFindingsReport,
} from "./claude-review-findings";
import {
  claudeMonitorSuggestionHooks, mergeClaudeHooks, type ClaudeMonitorSuggestionRequest,
} from "./claude-monitor-suggestion";
import { createClaudeEnvFile } from "./claude-env-file";
import {
  wholeProviderEnvOverlay,
  type ProviderEnvOverlayResolution,
  type ResolvedProviderEnvOverlay,
} from "../settings/provider-env-overlay-resolver";
import type { NamedReviewPullRequest } from "../../shared/review-command";
import { formatReviewOutputText, reviewEntryFindings } from "../../shared/review-output";

export type ClaudeBackendOptions = {
  onCompactionReleased?: (threadId: string) => void;
  resolveRoutedKey?: (id: string) => Promise<string | undefined>;
  routedKeyRevision?: (id: string) => string | undefined;
  assertOwnerAdmission?: () => void;
  store?: ClaudeSessionStore;
  query?: typeof query;
  getSessionInfo?: typeof getSessionInfo;
  getSessionMessages?: typeof getSessionMessages;
  getSubagentMessages?: typeof getSubagentMessages;
  /** Session reads for a Claude launched under another CLAUDE_CONFIG_DIR. */
  openSessionReader?: (env: NodeJS.ProcessEnv) => ClaudeSessionReader;
  inspectInstallation?: typeof inspectClaudeInstallation;
  signInWithClaudeCode?: typeof signInWithClaudeCode;
  signOutOfClaudeCode?: typeof signOutOfClaudeCode;
  /** Opens the gateway's sign-in page; Claude Code leaves that to its host. */
  openExternal?: (url: string) => Promise<void>;
  /** Starts `claude auth login --gateway-json`; tests substitute a fixture. */
  spawnGatewaySignIn?: ClaudeGatewaySpawn;
  /** Claude Code's user settings file; defaults to CLAUDE_CONFIG_DIR's. */
  claudeSettingsPath?: (env: NodeJS.ProcessEnv) => string;
  discoverModels?: typeof discoverClaudeModels;
  readCommands?: (params: { executable: string; env: NodeJS.ProcessEnv; cwd: string }) => Promise<SlashCommand[]>;
  /**
   * A folder's commands and Claude's skill listing, read through one session
   * that receives no prompt. Takes precedence over `readCommands`.
   */
  readCatalog?: (params: { executable: string; env: NodeJS.ProcessEnv; cwd: string }) => Promise<{
    commands: SlashCommand[];
    skills: ClaudeSkillEvidence[];
  }>;
  /** Finds skill folders Claude's context listing leaves out; defaults to the disk. */
  findSkillFiles?: (params: { cwd: string; env: NodeJS.ProcessEnv; names: readonly string[] }) => Promise<Map<string, ClaudeSkillFile>>;
  readMcpServers?: (params: { executable: string; env: NodeJS.ProcessEnv; cwd: string }) => Promise<McpServerStatus[]>;
  resolveEnv?: () => Promise<NodeJS.ProcessEnv>;
  /**
   * Writes the local plugin that carries PwrAgent's bundled skills and returns
   * its folder. Only a session launched for a turn that asks for the skills
   * loads it, so the operator's other Claude Code sessions never see them.
   */
  resolveSkillPlugin?: () => Promise<string>;
  /**
   * The operator's Settings environment rows for Claude Code, with vault keys
   * read. Applied after `claudeEnvironment()`, so a row may set a variable it
   * drops from the inherited environment, such as `ANTHROPIC_AUTH_TOKEN`.
   */
  resolveProviderEnvOverlay?: () => Promise<ProviderEnvOverlayResolution>;
  /** Changes whenever the overlay's launch environment would; holds no secret. */
  providerEnvRevision?: () => string | undefined;
  /** Model IDs the operator added in Settings, offered beside the discovered catalog. */
  readCustomModels?: () => readonly ProviderCustomModel[] | undefined;
  /** The operator's Claude context window setting; Claude Code's default when absent. */
  readContextWindow?: () => ClaudeContextWindowPreference | undefined;
  emit: (event: AgentEvent) => Promise<void>;
  /**
   * Claude opened a turn by itself. `scheduledBy` names the turns that can
   * have scheduled its work, when known. Claude can name them only after the
   * turn opened, always before its model runs, so this can be called twice.
   */
  onFollowUpTurnStarted?: (turn: { threadId: string; turnId: string; scheduledBy?: string[] }) => void;
  /** Called on the owning host after Claude confirms a thread's own session no longer exists. */
  onOwnSessionGone?: (event: ClaudeOwnSessionGoneEvent) => Promise<void> | void;
  request: (request: AppServerPendingRequestNotification, signal: AbortSignal) => Promise<unknown>;
  cancelRequest: (threadId: string, turnId: string, requestId: string) => Promise<void>;
  /** Account plan limits shared with the other providers; a private store when absent. */
  planLimits?: PlanLimitStore;
  /** Overrides CLAUDE_TASK_FOLLOW_UP_GRACE_MS. */
  taskFollowUpGraceMs?: number;
  /** Maximum wait for a CLI to finish its output after stdin closes. */
  exitNoticeDrainMs?: number;
  /** Maximum wait for launch-time MCP configuration. */
  mcpStartupTimeoutMs?: number;
  /** Overrides CLAUDE_LIVE_USAGE_INTERVAL_MS. */
  liveUsageIntervalMs?: number;
  /** Overrides CLAUDE_INTERRUPT_GRACE_MS. */
  interruptGraceMs?: number;
  /** Optional timer hooks for deterministic simulation tests. */
  setTimeout?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeout?: (timer: ReturnType<typeof setTimeout>) => void;
  /** Overrides CLAUDE_REWIND_PREVIEW_TIMEOUT_MS. */
  rewindPreviewTimeoutMs?: number;
  /** Workspace, branch, and pull request for a review card. Never fails a review. */
  /**
   * `pullRequests` are the targets the turn's `/code-review` named, when it
   * named any. `readsWorkingTree` is set when it named no target at all, so
   * it reviewed the checkout's current changes, uncommitted ones included.
   */
  resolveReviewContext?: (params: {
    threadId: string; cwd: string; pullRequests?: NamedReviewPullRequest[]; readsWorkingTree?: boolean;
  }) => Promise<AppServerReviewContext | undefined>;
  /**
   * Guidance to append to a Bash or Monitor result that waits on CI or polls,
   * or undefined. Asked after each such call during a turn.
   */
  suggestMonitorJob?: (params: ClaudeMonitorSuggestionRequest & {
    threadId: string; turnId: string;
  }) => Promise<string | undefined>;
  /**
   * Keeps a turn Claude starts on its own while the thread's lock holds it:
   * a task follow-up, a /loop wake-up or a session cron's fire. True once
   * the prompt is held to send at unlock; Claude then drops its turn.
   * False lets the turn run.
   */
  holdSelfStartedTurn?: (params: ClaudeSelfStartedTurn & { threadId: string; scheduledBy?: string[] }) => Promise<boolean>;
  readJobMonitorCreationPreference?: (threadId: string) => Promise<boolean>;
  /**
   * Saves the Sub-agents cards for Claude's own sub-agents (Agent tool
   * tasks). Called with the cards that changed, as each one starts and ends.
   */
  recordSubAgents?: (params: { threadId: string; subAgents: ClaudeSubAgentCard[] }) => Promise<void>;
  /** Automatic Token Miser hooks for Bash PreToolUse/PostToolUse/PostToolUseFailure and PostToolUse output reduction. */
  tokenMiser?: {
    prepareBashCommand: (params: {
      threadId: string;
      turnId: string;
      toolUseId: string;
      command: string;
      runInBackground?: boolean;
    }) => Promise<{ wrappedCommand: string } | undefined>;
    getOriginalBashCommand: (threadId: string, toolUseId: string) => string | undefined;
    confirmBashCompletion: (params: {
      threadId: string;
      toolUseId: string;
      output?: string;
      rejected?: boolean;
    }) => Promise<void>;
    discardBashCommand: (threadId: string, toolUseId: string) => Promise<void>;
    reducePostToolUseOutput: (params: {
      threadId: string;
      turnId: string;
      toolUseId: string;
      toolName: string;
      commandLabel: string;
      output: string;
    }) => Promise<string | undefined>;
  };
};

const claudeBackendLog = getMainLogger("pwragent:claude-backend");

/** How long an unasked retry waits after Claude could not list a folder's commands. */
const COMMAND_PROBE_COOLDOWN_MS = 60_000;
/** Shown to viewers on other machines too, so the cause stays in this machine's log. */
const CLAUDE_CATALOG_UNAVAILABLE = "Claude Code didn't list its commands and skills for this folder. The PwrAgent log on the project's machine has the cause.";

const MAX_TURN_STDERR_LENGTH = 4_096;

/** Error subtypes are authoritative even when the producer leaves is_error false. */
/** A Claude transcript's replay, with its messages and the last of each. */
function claudeReplay(
  entries: AppServerThreadEntry[], threadStatus: "active" | "idle",
): AppServerThreadReplay {
  const messages = entries.filter((entry): entry is AppServerThreadMessageEntry => entry.type === "message");
  return {
    entries, messages,
    lastUserMessage: messages.findLast((entry) => entry.role === "user")?.text,
    lastAssistantMessage: messages.findLast((entry) => entry.role === "assistant")?.text,
    pagination: { supportsPagination: false, hasPreviousPage: false },
    threadStatus,
  };
}

/** Shown to viewers on other machines too, so it names no "this computer". */
function claudeSaveFailure(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOSPC" || code === "EDQUOT") {
    return `The disk on this thread's computer is full (${code}), so PwrAgent stopped the turn. `
      + "Free some space there, then send another message to continue.";
  }
  return `Could not save Claude history: ${error instanceof Error ? error.message : String(error)}`;
}

/**
 * Only a live turn can be running. Saved history can say otherwise when the
 * turn's end never reached it: the disk was full, or PwrAgent quit mid-turn.
 * Rows of a background task that still runs come from its session, not here.
 */
function settleClaudeEntry(
  entry: AppServerThreadEntry, liveTurnId: string | undefined,
  ends: ReadonlyMap<string, AppServerThreadTurnMetadata>,
): AppServerThreadEntry {
  if (entry.turn && entry.turn.id === liveTurnId) return entry;
  const open = entry.turn?.status === "in_progress";
  const turn = open ? ends.get(entry.turn!.id) ?? { ...entry.turn!, status: "interrupted" as const } : entry.turn;
  const settled = open ? { ...entry, turn } : entry;
  if ((settled.type !== "activity" && settled.type !== "review" && settled.type !== "reasoning") || settled.status !== "in_progress") return settled;
  // A row can only have completed if its turn did since this history was read.
  const status = turn?.status === "failed" ? "failed" : open && turn?.status === "completed" ? "completed" : "cancelled";
  if (settled.type === "reasoning") return { ...settled, status: "completed" };
  if (settled.type === "review") return { ...settled, status };
  return {
    ...settled, status,
    details: settled.details.map((detail) => detail.status === "in_progress" ? { ...detail, status } : detail),
  };
}

function claudeResultFailure(message: SDKResultMessage): string | undefined {
  if (message.stop_reason === "refusal") {
    return message.subtype === "success" && message.result.trim()
      ? message.result : "Claude declined the request. Review the request before continuing.";
  }
  if (message.subtype === "success" && message.stop_reason === "max_tokens") {
    return "Claude reached the output token limit before completing the response. Send another message to continue.";
  }
  if (message.subtype === "success" && !message.is_error) return undefined;
  const detail = message.subtype === "success" ? message.result : message.errors.join("\n");
  if (detail.trim()) return detail;
  switch (message.subtype) {
    case "error_max_turns": return "Claude reached the maximum number of turns.";
    case "error_max_budget_usd": return "Claude reached the configured spending limit.";
    case "error_max_structured_output_retries": return "Claude could not produce the required structured output.";
    default: return `Claude reported an error without details (${message.subtype}).`;
  }
}

/**
 * Claude Code deletes a session after `cleanupPeriodDays` (30 by default),
 * but a PwrAgent thread keeps its own transcript with no age limit. Never
 * change that setting here: it governs every session on the machine.
 */
const CLAUDE_SESSION_CLEANUP_NOTE = "Claude Code deletes sessions that have been idle longer than its "
  + "cleanupPeriodDays setting (30 days by default). This thread's transcript is still here.";

const CLAUDE_SESSION_ARCHIVED_NOTE = "Claude Code deletes sessions that have been idle longer than its "
  + "cleanupPeriodDays setting (30 days by default). This thread has been archived with its transcript intact.";

const CLAUDE_CONTINUE_NOTE = "Choose Continue in a new session to carry on "
  + "with this thread's own record of the conversation.";

const CLAUDE_RESTORE_CONTINUE_NOTE = "Choose Continue in a new session to restore it and carry on "
  + "with this thread's own record of the conversation.";

export const CLAUDE_SESSION_GONE_MESSAGE = "Claude no longer has this conversation, so it cannot continue it. "
  + `${CLAUDE_SESSION_ARCHIVED_NOTE} ${CLAUDE_RESTORE_CONTINUE_NOTE}`;

export const CLAUDE_FORK_SOURCE_GONE_MESSAGE = "Claude no longer has the conversation this thread was forked from, "
  + `so it cannot continue it. ${CLAUDE_SESSION_CLEANUP_NOTE} ${CLAUDE_CONTINUE_NOTE}`;

export const CLAUDE_SESSION_STILL_PRESENT_MESSAGE = "Claude still has this conversation. Send your message again to continue it.";

export const CLAUDE_SESSION_GONE_REWIND_MESSAGE = "Claude no longer has this conversation, so it cannot rewind it. "
  + CLAUDE_SESSION_ARCHIVED_NOTE;

export type ClaudeOwnSessionGoneEvent = {
  threadId: string;
  sdkSessionId: string;
  source: "resume" | "rewind";
};

export type ClaudeGoneSessionAutoArchiveDecisionInput = {
  source: "resume" | "rewind";
  sdkSessionId?: string;
  fork?: boolean;
  ephemeral?: boolean;
  alreadyArchived?: boolean;
  cancelled?: boolean;
  federatedRemote?: boolean;
};

/**
 * Auto-archive only when the owning host itself confirms that a durable,
 * unarchived thread's own Claude session no longer exists. Unstarted forks
 * (`fork: true`, which have no own session yet), ephemeral helpers,
 * cancelled turns, and federated remote observations stay untouched.
 */
export function shouldAutoArchiveGoneClaudeSession(
  input: ClaudeGoneSessionAutoArchiveDecisionInput,
): boolean {
  return Boolean(input.sdkSessionId)
    && input.fork !== true
    && input.ephemeral !== true
    && input.alreadyArchived !== true
    && input.cancelled !== true
    && input.federatedRemote !== true;
}

class ClaudeRewindSessionGoneError extends Error {
  constructor(readonly sdkSessionId: string) {
    super(CLAUDE_SESSION_GONE_REWIND_MESSAGE);
  }
}

class ClaudeStartupSessionGoneError extends Error {
  constructor(readonly sdkSessionId: string, cause: unknown) {
    super(CLAUDE_SESSION_GONE_MESSAGE, { cause });
  }
}

/** The CLI resolves a relative config directory at launch. Neither the
 * desktop SDK nor the reader worker runs in the thread's directory. */
function claudeSessionReadEnv(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  const dir = env.CLAUDE_CONFIG_DIR;
  return dir && !path.isAbsolute(dir) ? { ...env, CLAUDE_CONFIG_DIR: path.resolve(cwd, dir) } : env;
}

/**
 * Whether the SDK's session reads (`getSessionInfo`, `getSessionMessages`)
 * see the sessions of a Claude launched with `env`. They read this process's
 * CLAUDE_CONFIG_DIR (default `~/.claude`), not `Options.env`, and the SDK has
 * no option to point them elsewhere.
 */
function claudeSessionReadsSee(env: NodeJS.ProcessEnv | undefined): boolean {
  const configDir = (value: string | undefined) => path.resolve(value ?? path.join(homedir(), ".claude"));
  return configDir(env?.CLAUDE_CONFIG_DIR) === configDir(process.env.CLAUDE_CONFIG_DIR);
}

/**
 * True only when Claude has no file for the session in any project folder.
 * A search of every folder grows with each project Claude has seen (about
 * 9 ms per thousand), so look in the folder that wrote the session first;
 * it is nearly always there.
 */
async function claudeSessionGone(sdkSessionId: string, reader: ClaudeSessionReads, dir?: string): Promise<boolean> {
  if (dir) {
    try {
      if (await reader.getSessionInfo(sdkSessionId, { dir }) !== undefined) return false;
    } catch (error) {
      if (error instanceof ClaudeSessionReaderError) throw error;
      // One unreadable folder says nothing about the others.
    }
  }
  try {
    return await reader.getSessionInfo(sdkSessionId) === undefined;
  } catch (error) {
    // A failed reader knows nothing of the session; say why it failed.
    if (error instanceof ClaudeSessionReaderError) throw error;
    return false;
  }
}

/**
 * Resuming a deleted session fails before the session starts, with this
 * error naming the session. Only that session's error matches: another
 * resume failure keeps Claude's own message.
 */
function claudeResumedSessionGone(errors: string[], resumed: LiveSession["resumed"]): string | undefined {
  if (!resumed) return undefined;
  const expected = `No conversation found with session ID: ${resumed.sdkSessionId}`;
  if (!errors.some((error) => error.trim() === expected)) return undefined;
  return resumed.fork ? CLAUDE_FORK_SOURCE_GONE_MESSAGE : CLAUDE_SESSION_GONE_MESSAGE;
}

function claudeExceptionMessage(error: unknown, stderr: string, redact?: (text: string) => string): string {
  // Shown in the thread: a proxy URL in either may carry a password, and a
  // provider error may repeat a Settings vault value.
  const message = redactUrlCredentials(
    (error instanceof Error ? error.message : String(error)).trim()
      || stderr.trim()
      || "Claude failed without providing error details.",
  );
  return redact ? redact(message) : message;
}

/** Variables that change which account or endpoint Claude Code's requests use. */
const CLAUDE_AUTH_CHANGING_ENV_NAMES = new Set<string>([
  ...CLAUDE_ALTERNATE_ENDPOINT_ENV_NAMES,
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_PROFILE",
]);

/**
 * How long a settled task may go unanswered before the session closes without
 * its follow-up. Claude normally answers a task notification with a native turn
 * of its own; this bounds the wait when it does not.
 */
const CLAUDE_TASK_FOLLOW_UP_GRACE_MS = 5_000;
/** Bounds each MCP step of a launch. Raise `START_TURN_TIMEOUT_MS` with it. */
export const CLAUDE_MCP_STARTUP_TIMEOUT_MS = 30_000;

function checkClaudeMcpServerResults(
  servers: NonNullable<Options["mcpServers"]>,
  errors: Awaited<ReturnType<Query["setMcpServers"]>>["errors"],
  threadId: string,
): void {
  const failedServers = Object.keys(servers).filter((name) => Object.hasOwn(errors, name));
  if (failedServers.length > 0) {
    // SDK error text can contain credentials or server configuration.
    claudeBackendLog.warn("Claude could not connect to some MCP servers", {
      threadId, serverNames: failedServers.slice(0, 20), failedServerCount: failedServers.length,
    });
  }
  // The SDK has already applied the other servers. Keep the native
  // PwrAgent connection check and fallback specific to its own server.
  if (failedServers.includes(PWRAGENT_TOOL_NAMESPACE)) {
    throw new Error("Claude Code could not connect to PwrAgent's MCP server. Try again.");
  }
}

async function configureClaudeStartupMcp(
  query: Query,
  servers: NonNullable<Options["mcpServers"]>,
  { initialize, signal, timeoutMs, threadId, verifyOwnedConnection = false }: {
    initialize: boolean; signal: AbortSignal; timeoutMs: number; threadId: string; verifyOwnedConnection?: boolean;
  },
): Promise<void> {
  const timer = new AbortController();
  const waitSignal = AbortSignal.any([signal, timer.signal]);
  try {
    signal.throwIfAborted();
    await Promise.race([
      (async () => {
        if (initialize) {
          const result = await query.initializationResult();
          // Host-resident SDK servers are registered separately from CLI servers.
          if (Object.values(servers).some((server) => server.type !== "sdk") && result.mcp_servers_applied !== true) {
            throw new Error("Claude Code did not apply the MCP configuration. Check the connections and try again.");
          }
        } else {
          const result = await query.setMcpServers(servers).catch((error: unknown) => {
            throw new Error("Claude Code could not attach the MCP servers. Check the connections and try again.", { cause: error });
          });
          waitSignal.throwIfAborted();
          checkClaudeMcpServerResults(servers, result.errors, threadId);
        }
        if (verifyOwnedConnection) {
          waitSignal.throwIfAborted();
          const status = (await query.mcpServerStatus()).find(({ name }) => name === PWRAGENT_TOOL_NAMESPACE);
          if (status?.status !== "connected") throw new Error("Claude did not connect the native PwrAgent MCP server.");
        }
      })(),
      delay(timeoutMs, undefined, { signal: waitSignal, ref: false }).then(() => {
        throw new Error("Claude Code timed out applying the MCP configuration. Try again.");
      }),
    ]);
  } finally {
    timer.abort();
  }
}

async function readClaudeJobMonitorCatalog(query: Query): Promise<boolean | undefined> {
  const server = (await query.mcpServerStatus()).find(({ name }) => name === PWRAGENT_TOOL_NAMESPACE);
  return server?.status === "connected"
    ? server.tools?.some(({ name }) => name === "create_monitor_delegation")
    : undefined;
}

/**
 * The shortest gap between usage reports while a turn runs. Each report is a
 * usage probe and one write of the turn's usage row (about 57 KB of WAL), so
 * a thread that streams for an hour writes about 6.8 MB, and none while idle.
 */
const CLAUDE_LIVE_USAGE_INTERVAL_MS = 30_000;

/**
 * How long Stop waits for Claude to end an interrupted turn before ending it
 * locally. The process stays up either way, for the tasks it runs.
 */
const CLAUDE_INTERRUPT_GRACE_MS = 5_000;

/**
 * How long the confirmation waits for Claude's file dry run. The confirm
 * button waits on it, so a CLI that never answers must not hold it forever.
 */
const CLAUDE_REWIND_PREVIEW_TIMEOUT_MS = 30_000;

/** The longest wait before re-reading the wakes Claude scheduled. */
const CLAUDE_WAKE_EXPIRY_MAX_DELAY_MS = 24 * 60 * 60_000;

/** The CLI drops queued messages along with the interrupted turn. */
const CLAUDE_INTERRUPT_CANCEL_QUEUED = "interrupt_cancel_queued_v1";

/** The SDK sends cancelQueued, which its declared signature omits. */
type ClaudeInterruptQuery = Query & {
  interrupt(options?: { cancelQueued?: boolean }): ReturnType<Query["interrupt"]>;
};

const CLAUDE_WAKE = Symbol("claude-wake");

/** The system messages that start, change, or end a Claude task. */
const CLAUDE_TASK_SUBTYPES = new Set<string>([
  "task_started", "task_updated", "task_progress", "task_notification", "background_tasks_changed",
]);

/** Whether cumulative model totals record any work. */
function claudeHasModelUsage(modelUsage: SDKResultMessage["modelUsage"] | undefined): modelUsage is SDKResultMessage["modelUsage"] {
  return Boolean(modelUsage) && Object.values(modelUsage!).some((value) =>
    value.inputTokens + value.outputTokens + value.cacheReadInputTokens + value.cacheCreationInputTokens > 0);
}

/** A promise settled from outside; `settled` says whether it has been. */
type ClaudeDeferred = { promise: Promise<void>; resolve: () => void; settled: boolean };

function claudeDeferred(): ClaudeDeferred {
  let settle!: () => void;
  const deferred: ClaudeDeferred = {
    promise: new Promise<void>((resolve) => { settle = resolve; }),
    resolve: () => { deferred.settled = true; settle(); },
    settled: false,
  };
  return deferred;
}

function claudeWakeSignal(): { promise: Promise<typeof CLAUDE_WAKE>; wake: () => void } {
  let wake!: () => void;
  const promise = new Promise<typeof CLAUDE_WAKE>((resolve) => { wake = () => resolve(CLAUDE_WAKE); });
  return { promise, wake };
}

/** Signed out, or billed outside a Claude subscription: no plan limit applies. */
function claudeHasNoPlanLimits({ authStatus, authMethod }: ClaudeInstallation): boolean {
  return authStatus === "sign-in-required" || authMethod === "api-key" || authMethod === "gateway" || authMethod === "external";
}

/** Tells accounts apart without keeping their identifiers. */
/**
 * How long a turn's account waits for its session's first init to name the
 * account. The wait also ends at the turn's result, failure, or session close.
 */
const ACCOUNT_CHECK_WAIT_MS = 10_000;

function settledSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => { resolve = settle; });
  return { promise, resolve };
}

function claudeAccountId(info: AccountInfo): string {
  return createHash("sha256")
    .update(JSON.stringify([info.apiProvider ?? "", info.organization ?? "", info.email ?? ""]))
    .digest("hex");
}

function claudeAccountKey(info: AccountInfo): string {
  return claudeAccountId(info).slice(0, 16);
}

/** One desktop turn: what the operator sees start and end. */
type RunningTurn = {
  turnId: string;
  authSequence: number;
  /** Claude turn ids are UUIDv4 and carry no time, so report the start. */
  startedAt: number;
  entries: Map<string, AppServerThreadEntry>;
  /**
   * Last persisted revision of each row. The turn's end writes changed rows
   * and one record with the final turn status.
   */
  savedEntries: Map<string, string | ClaudeChecklistPlan>;
  started?: boolean;
  /** Claude began this turn itself, answering a settled task. */
  followUp?: boolean;
  /**
   * Input UUIDs no result has acknowledged yet: steers, and the prompt of a
   * turn sent into a live session.
   */
  pendingSteers: Set<string>;
  /** The SDK emits one assistant message per content block, sharing an id. */
  completedMessageText: Map<string, string>;
  /** Streamed text/reasoning entry ids not yet persisted to disk. */
  unsavedStreamedIds: Set<string>;
  /** Monotonic first-observed sequence for streamed messages and reasoning entries. */
  entryOrder: Map<string, number>;
  entryOrderSeq: number;
  /** Provider-reported reset timestamp (epoch ms) when a rate_limit_event rejects this turn. */
  rateLimitResetAt?: number;
  /** Current SSE message id for this turn's stream_events; never leaks across turns. */
  streamMessageId: string;
  /** Tracks live and reconciled thinking/redacted_thinking blocks for this turn. */
  reasoning: ClaudeTurnReasoningTracker;
  checklist?: ClaudeChecklist;
  pendingChecklistCalls: Map<string, ChecklistTool>;
  /** ReportFindings calls the CLI has not yet accepted, by tool-use id. */
  pendingReports: Map<string, { report: ClaudeFindingsReport; model?: string; input: unknown }>;
  /** Some successful tools update existing state without adding transcript entries. */
  hasCompletedToolActivity: boolean;
  /** Each successful file edit's diff, in order: the turn's live diff. */
  fileDiffs: string[];
  /** Each artifact tool call's action, by tool-use id: its result carries the page's link. */
  artifactCalls: Map<string, { action: string; input: Record<string, unknown> }>;
  /** Only top-level REPL calls may expose their direct tools here. */
  codeToolUseIds: Set<string>;
  ending?: boolean;
  titlePrompt?: string;
  /** Owned by the turn, but never awaited by the streaming message pump. */
  titleUpdate?: Promise<boolean>;
  /** The latest native result; the turn reports it when it ends. */
  lastResult?: SDKResultMessage;
  lastResultSeq: number;
  resultSummary?: Record<string, unknown>;
  /** Why Claude says the turn failed, from a result or an assistant API error. */
  resultFailure?: string;
  /** Set when Claude confirms this thread's own resumed SDK session no longer exists. */
  goneOwnSdkSessionId?: string;
  /** Cumulative model totals when the turn began; the turn bills the rest. */
  usageBaseline?: ClaudeSession["modelUsage"];
  /** An old session with no baseline cannot attribute its first totals. */
  needsUsageBaseline: boolean;
  /** Usage reports while the turn runs; stopped before its final report. */
  liveUsage?: LiveUsageRefresh;
  /** Stop interrupted Claude rather than ending the query, so the turn ends cancelled. */
  interrupted?: boolean;
  /** Claude did not answer the interrupt in time; the turn ends without it. */
  abandoned?: boolean;
  /** True while this turn is running a `/compact` command. */
  isCompactCommand?: boolean;
  /** SDK compaction can finish while the same ordinary turn continues. */
  sdkCompacting?: boolean;
  /** Settles once the turn has reported its end. */
  ended: ClaudeDeferred;
};

type LiveUsageRefresh = {
  lastAt: number;
  timer?: ReturnType<typeof setTimeout>;
  running?: Promise<void>;
  /** A message arrived during a report; schedule another after it. */
  again: boolean;
  stopped: boolean;
};

/** What a live session was launched with, compared when a turn reuses it. */
type ClaudeSessionConfig = {
  model?: string;
  /** Exact model ID sent to Claude Code (native-1M variants strip `[1m]` on the wire). */
  wireModel?: string;
  /** Process-level 1M vs 200k mode (`CLAUDE_CODE_DISABLE_1M_CONTEXT`), fixed at spawn. */
  contextWindow: ClaudeContextWindowPreference;
  effort?: Options["effort"];
  permissionMode: NonNullable<Options["permissionMode"]>;
  instructions?: string;
  mcpServers?: Options["mcpServers"];
  mcpKey: string;
  strictMcpConfig?: boolean;
  /** The plugin with PwrAgent's bundled skills the process loads, if any. */
  skillPlugin?: string;
  /** The agent tool catalog PwrAgent's MCP server listed when the process started. */
  agentToolCatalogKey?: string;
  routedApiKeyId?: string;
  routedKeyRevision?: string;
  /** The Settings environment the process started with; a change relaunches it between turns. */
  providerEnvRevision?: string;
  jobMonitorCreationEnabled?: boolean | "unverified";
  /** Tools Claude runs without asking, fixed when the process starts. */
  allowedTools: string[];
  /** The thread's other linked directories, fixed when the process starts. */
  additionalDirectories: string[];
  /** The thread environment's captured toolchain variables. */
  shellEnvironment?: Record<string, string>;
  shellEnvironmentKey: string;
};

/**
 * One SDK query and CLI process per thread. A desktop turn ends at Claude's
 * native result, but closing the query kills every background task, so the
 * session stays open while a task runs and carries the turns that follow.
 */
type LiveSession = {
  session: ClaudeSession;
  controller: AbortController;
  query?: Query;
  ownedMcp?: OwnedAgentToolMcpRegistration;
  done?: Promise<void>;
  input: ClaudeInputStream;
  inputWrites: Promise<void>;
  config: Omit<ClaudeSessionConfig, "mcpKey"> & { mcpKey: string | undefined };
  jobMonitorCatalogRefresh?: Promise<void>;
  /** The desktop turn now open, if any. */
  turn?: RunningTurn;
  /** The latest desktop turn; a request between turns belongs to it. */
  lastTurnId: string;
  /** Released when the session closes, such as the turns' MCP grants. */
  onClosed: (() => void)[];
  /** Process-local temp `CLAUDE_ENV_FILE` cleanup; never carried across relaunches. */
  envFileCleanup?: () => void;
  closing?: boolean;
  closed?: boolean;
  /** Its owner released the thread: the process ends with the turn, tasks and all. */
  released?: boolean;
  contextWindow?: ClaudeSession["contextWindow"];
  /** One background context probe at a time; a request while it runs reruns it once. */
  contextRefresh?: { promise: Promise<void>; again: boolean };
  titleEnv?: NodeJS.ProcessEnv;
  usesProviderAuth?: boolean;
  accountEpoch: number;
  providerAccount?: { accountId: string; planType: string };
  /** Shell commands and sub-agents this process runs. */
  tasks: ClaudeTaskTracker;
  /** The rows last published through `thread/backgroundTasks/updated`: commands only. */
  publishedTasks: AppServerBackgroundTask[];
  publishedTaskKey: string;
  /** Each sub-agent card as last recorded, keyed by monitor id. */
  recordedSubAgentKeys: Map<string, string>;
  /** Each running sub-agent's line as last published, by monitor id. */
  publishedActivities: ReadonlyMap<string, string>;
  /** Turns Claude scheduled in this process: /loop wake-ups and session crons. */
  sessionWakes: ClaudeSessionWakeTracker;
  /** The set last published through `thread/sessionWakes/updated`. */
  publishedWakeKey: string;
  /** Re-reads the wakes when the soonest one stops holding the session. */
  wakeExpiryTimer?: ReturnType<typeof setTimeout>;
  /** Tool rows a task may still settle, with the desktop turn that shows them. */
  toolRows: Map<string, {
    entry: AppServerThreadActivityEntry; turnId: string; toolName: string;
    taskRun?: { taskId: string; runId: string };
  }>;
  /** Tool calls answered with a background placeholder and not yet settled. */
  launchedToolUseIds: Set<string>;
  /** Web calls still loading after the CLI yielded to a user message. */
  detachedToolUseIds: Set<string>;
  /** The turn that started each background task, by task and by tool call. */
  taskTurnIds: Map<string, string>;
  /** The turns behind a prompt Claude submitted on its own, until its turn opens. */
  selfStartedBy?: string[];
  /** The Claude session this process resumed; a fork resumes its source's. */
  resumed?: { sdkSessionId: string; fork: boolean };
  /** Set at the first native init; a follow-up turn's init repeats it. */
  initialized?: boolean;
  /** Settles once the first init has confirmed the signed-in account, or the session closed. */
  accountChecked: { promise: Promise<void>; resolve: () => void };
  /** Message counters that order a result against task notifications. */
  messageSeq: number;
  lastResultSeq: number;
  lastActivitySeq: number;
  lastNotificationSeq: number;
  /** Claude's own session state, when the CLI reports one. */
  sessionState?: "idle" | "running" | "requires_action";
  /** Wakes the message pump while it waits for the next message. */
  wake: ReturnType<typeof claudeWakeSignal>;
  followUpTimer?: ReturnType<typeof setTimeout>;
  /** The message counter at which the follow-up grace expired. */
  followUpWaivedAt?: number;
  /**
   * Prompts Claude started on its own that a lock held, each still to end
   * in its own result. The init and banner a dropped prompt emits open no turn.
   */
  heldSelfStarts: number;
  /** Keep only a bounded tail; emit it only when a turn fails. Vault values are masked. */
  stderr: string;
  /** Masks the Settings vault values this process was started with. */
  redactSecrets?: (text: string) => string;
  /** Protocol features the CLI advertised at init. */
  capabilities?: string[];
};

/** A turn is already open for the thread, so the message must wait in the queue. */
export class ClaudeTurnActiveError extends Error {}

/** Whether a Claude turn input invokes the native `/compact` slash command. */
export function isClaudeCompactTurnInput(input: readonly AppServerTurnInputItem[]): boolean {
  if (input.length === 0) return false;
  let firstNonWhitespaceText: string | undefined;
  let firstNonWhitespaceIndex = -1;
  for (const item of input) {
    if (item.type !== "text") return false;
    if (firstNonWhitespaceIndex < 0) {
      const index = item.text.search(/\S/);
      if (index >= 0) {
        firstNonWhitespaceText = item.text;
        firstNonWhitespaceIndex = index;
      }
    }
  }
  if (firstNonWhitespaceText === undefined) return false;
  const prefix = firstNonWhitespaceText.slice(firstNonWhitespaceIndex, firstNonWhitespaceIndex + 9);
  return /^\/compact(?:\s|$)/i.test(prefix);
}

type ClaudeTurnParams = {
  /** Owner-only admission pin. Never relaunch or substitute a process for this turn. */
  factoryAccountId?: string;
  /** Cross the reservation boundary only when the verified session can accept the prompt. */
  factorySubmitting?: () => void;
  threadId: string; input: AppServerTurnInputItem[]; model?: string; reasoningEffort?: string;
  executionMode?: ThreadExecutionMode; instructions?: string;
  isCompactCommand?: boolean;
  readAgentMemory?: () => Promise<string | undefined>;
  mcpServers?: Options["mcpServers"];
  registerOwnedMcp?: (child: ChildProcess, isCurrent: () => boolean) => Promise<OwnedAgentToolMcpRegistration | undefined>;
  strictMcpConfig?: boolean;
  /**
   * The plugin with PwrAgent's bundled skills, from `prepareSkillPlugin`,
   * for a thread that has the tools they drive.
   */
  skillPlugin?: string;
  /**
   * Names the agent tool catalog PwrAgent's MCP server lists now, such as a
   * federation member's role. Claude lists a server's tools when it connects
   * and keeps the list, so a change relaunches the session.
   */
  agentToolCatalogKey?: string;
  routedApiKeyId?: string;
  /** Expected creation-tool availability in the PwrAgent MCP catalog for this prompt. */
  jobMonitorCreationEnabled?: boolean;
  /** Plan runs this turn in Claude's read-only plan mode. */
  collaborationMode?: AppServerCollaborationModeRequest;
  /** Directories attached to the thread after it was created. */
  attachedDirectories?: readonly LinkedDirectorySummary[];
  /** Variables the thread environment's setup captured, such as PATH. */
  shellEnvironment?: Record<string, string>;
  /**
   * Who sent the prompt when it was not the operator. The live user item
   * carries it, so the transcript labels the message before any read.
   */
  messageOrigin?: AppServerThreadMessageOrigin;
};

type ClaudeTurnStart = { backend: "claude"; threadId: string; turnId: string };

const CLAUDE_EFFORTS = new Set<string>(["low", "medium", "high", "xhigh", "max"]);

/** Every directory linked to the thread except its working directory, in a stable order. */
function claudeAdditionalDirectories(session: ClaudeSession, attached: readonly LinkedDirectorySummary[] = []): string[] {
  const paths = [...session.thread.linkedDirectories, ...attached].flatMap((directory) => {
    const activePath = directory.kind === "worktree" ? directory.worktreePath ?? directory.path : directory.path;
    return activePath ? [activePath] : [];
  });
  const cwd = path.resolve(session.cwd);
  return [...new Set(paths.map((directory) => path.resolve(directory)))]
    .filter((directory) => directory !== cwd).sort();
}

function claudeSessionConfig(
  params: ClaudeTurnParams,
  session: ClaudeSession,
  resolution: { wireModel: string | undefined; contextWindow: ClaudeContextWindowPreference },
): ClaudeSessionConfig {
  return {
    model: params.model ?? session.thread.model,
    wireModel: resolution.wireModel,
    contextWindow: resolution.contextWindow,
    effort: CLAUDE_EFFORTS.has(params.reasoningEffort ?? "") ? params.reasoningEffort as Options["effort"] : undefined,
    permissionMode: params.collaborationMode?.mode === "plan"
      ? "plan" : claudePermissionMode(params.executionMode ?? session.thread.executionMode ?? "default"),
    instructions: params.instructions,
    mcpServers: params.mcpServers,
    mcpKey: JSON.stringify(params.mcpServers ?? {}),
    strictMcpConfig: params.strictMcpConfig,
    skillPlugin: params.skillPlugin,
    agentToolCatalogKey: params.agentToolCatalogKey,
    routedApiKeyId: params.routedApiKeyId,
    jobMonitorCreationEnabled: params.jobMonitorCreationEnabled,
    allowedTools: claudeAllowedTools(params.mcpServers),
    additionalDirectories: claudeAdditionalDirectories(session, params.attachedDirectories),
    shellEnvironment: params.shellEnvironment,
    shellEnvironmentKey: JSON.stringify(
      Object.entries(params.shellEnvironment ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    ),
  };
}

/** A turn's id is a v4 UUID, and doubles as its prompt's SDK UUID. */
function claudePromptUuid(turn: RunningTurn): NonNullable<SDKUserMessage["uuid"]> {
  return turn.turnId as NonNullable<SDKUserMessage["uuid"]>;
}

/** An entry's saved content, apart from the status its turn's end record supplies. */
function claudeSavedEntryVersion(entry: AppServerThreadEntry): string | ClaudeChecklistPlan {
  // Each checklist revision replaces the row. Only its turn metadata can change in place.
  if (isClaudeChecklistPlan(entry)) return entry;
  return createHash("sha256").update(JSON.stringify({ ...entry, turn: entry.turn?.id })).digest("base64");
}

/** A session read before the turn has no baseline yet; the caller sets it. */
function claudeTurn(threadId: string, authSequence: number, session?: ClaudeSession, followUp = false): RunningTurn {
  const turnId = randomUUID();
  const entries = new Map<string, AppServerThreadEntry>();
  const entryOrder = new Map<string, number>();
  let entryOrderSeq = 0;
  const unsavedStreamedIds = new Set<string>();
  const turn: RunningTurn = {
    ended: claudeDeferred(),
    turnId, authSequence, startedAt: Date.now(), entries, savedEntries: new Map(), pendingSteers: new Set(),
    completedMessageText: new Map(), unsavedStreamedIds, entryOrder, entryOrderSeq: 0, streamMessageId: "",
    reasoning: new ClaudeTurnReasoningTracker(threadId, turnId, entries, undefined, (id) => {
      if (!entryOrder.has(id)) {
        entryOrderSeq = Math.max(entryOrderSeq, turn.entryOrderSeq) + 1;
        turn.entryOrderSeq = entryOrderSeq;
        entryOrder.set(id, entryOrderSeq);
      }
      if (!turn.savedEntries.has(id)) unsavedStreamedIds.add(id);
    }),
    pendingChecklistCalls: new Map(), pendingReports: new Map(), hasCompletedToolActivity: false, fileDiffs: [],
    artifactCalls: new Map(), codeToolUseIds: new Set(), lastResultSeq: 0,
    usageBaseline: session?.modelUsage, needsUsageBaseline: Boolean(session?.sdkSessionId) && !session?.modelUsage,
    ...(followUp ? { followUp, started: true } : {}),
  };
  return turn;
}

/** One input pump owns the SDK's stdin until the live session closes. */
class ClaudeInputStream {
  private readonly messages: SDKUserMessage[] = [];
  private wake?: () => void;
  private closed = false;

  push(message: SDKUserMessage): void {
    if (this.closed) throw new Error("Claude input is closed.");
    this.messages.push(message);
    this.wake?.();
  }

  close(): void {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (!this.closed) {
      const message = this.messages.shift();
      if (message) yield message;
      else await new Promise<void>((resolve) => { this.wake = resolve; });
    }
  }
}

export class ClaudeBackend {
  private readonly store: ClaudeSessionStore;
  private readonly sessions = new Map<string, LiveSession>();
  /** Where each sub-agent transcript was last found, by thread and task. */
  private readonly subAgentTranscriptSources = new Map<string, { sessionId: string; dir?: string }>();
  /** Threads whose first turn is reading its session, before a query exists. */
  private readonly starting = new Map<string, AbortController>();
  /** Threads currently admitting/continuing or relaunching a turn before `live.turn` is set. */
  private readonly continuing = new Set<string>();
  /** Turn starts can still read the store before they enter sessions. */
  private readonly turnStarts = new Set<Promise<ClaudeTurnStart>>();
  /**
   * Every session's message pump until it settles. A session leaves
   * `sessions` before its last turn's terminal event has reached listeners.
   */
  private readonly sessionRuns = new Set<Promise<void>>();
  /** How recent turns ended. A read can hold history from just before the end was saved. */
  private readonly recentTurnEnds = new Map<string, AppServerThreadTurnMetadata>();
  private closing = false;
  private closeOperation?: Promise<void>;
  /** Threads a rewind is changing; a message for one waits in the queue. */
  private readonly rewinding = new Set<string>();
  /** Threads recovering into a new session after their upstream Claude session was deleted. */
  private readonly recovering = new Map<string, Promise<void>>();
  private readonly resumeChecks = new Map<string, Promise<boolean>>();
  /**
   * Control queries a rewind runs against a thread's session. A turn waits
   * for them to close, so two CLI processes never resume one session.
   */
  private readonly rewindQueries = new Map<string, Promise<void>>();
  private installation: ClaudeInstallation = { authStatus: "unknown" };
  private installationCheckFinished = false;
  private authSequence = 0;
  private authObservation = { sequence: 0, expired: false };
  private signInOperation?: Promise<void>;
  private signInController?: AbortController;
  private gatewaySignIn?: ClaudeGatewaySignInSession;
  private discovery?: { installation: Promise<void>; models?: Promise<void> };
  private modelDiscovery?: { epoch: number; promise: Promise<void> };
  /**
   * Bumped when the sign-in changes. A model discovery serves only the sign-in
   * epoch it started in: a later request does not reuse it, and its answer is
   * not published once the epoch has moved on. Default context window changes
   * re-project the verified catalog locally instead of bumping the epoch.
   */
  private launchEpoch = 0;
  private latestProviderSession?: string;
  private observedExtraUsage?: { epoch: number; accountId?: string; extraUsage: FactoryClaudeExtraUsage };
  private readonly discoveryOperations = new Set<Promise<unknown>>();
  private readonly discoveryController = new AbortController();
  private nextModelRefreshAt = 0;
  private models?: BackendModelOption[];
  private sdkCatalogResolutions?: ReadonlyMap<string, string | undefined>;
  private verifiedModelEpoch?: number;
  // Account-wide, so one thread's turn must never clear another's view. The
  // entry's account is `claudeAccountKey`; its plan is the subscription
  // Claude reports (`max`, `pro`).
  private readonly planLimits: PlanLimitStore;
  private readonly ownsPlanLimits: boolean;
  private readonly unsubscribePlanLimits: () => void;
  private rateLimitsLoad?: Promise<void>;
  private rateLimitWrites = Promise.resolve();
  // The skill listing Claude last reported per working directory, and the
  // catalog split from it and the command list. Project commands and skills
  // differ by folder, so the folder is the key.
  private readonly skillEvidenceByCwd = new Map<string, readonly ClaudeSkillEvidence[]>();
  private readonly catalogByCwd = new Map<string, ClaudeCommandCatalog>();
  private readonly catalogVersions = new Map<string, number>();
  private readonly commandProbes = new Map<string, Promise<ClaudeCommandCatalog>>();
  private readonly mcpServerProbes = new Map<string, Promise<McpServerStatus[]>>();
  private readonly commandProbeFailedAt = new Map<string, number>();
  private terminalCommands = new Set(CLAUDE_TERMINAL_COMMANDS_SEED);

  constructor(private readonly options: ClaudeBackendOptions) {
    this.store = options.store ?? new ClaudeSessionStore(
      resolveActiveProfilePath("state/claude"),
      resolveActiveProfilePath("state/thread-images/claude"),
    );
    this.ownsPlanLimits = !options.planLimits;
    this.planLimits = options.planLimits ?? new PlanLimitStore();
    // summary() hides a window once it resets. Tell listeners when that
    // happens, so a surface that refreshes only on events drops the row.
    this.unsubscribePlanLimits = this.planLimits.subscribe((provider) => {
      if (provider !== "claude") return;
      this.emit({ method: "backend/providerStatus/updated", params: { backend: "claude" } }).catch((error: unknown) => {
        claudeBackendLog.warn("Could not report an expired Claude usage limit", error);
      });
    });
  }

  async discover(options: { models?: boolean | "background-gateway" } = {}): Promise<void> {
    if (this.closing) return;
    const discovery = this.discovery ??= { installation: this.discoverInstallation() };
    if (options.models === false) return await discovery.installation;
    // A catalog request can extend an installation-only check. All callers
    // share the same version and auth probes.
    discovery.models ??= discovery.installation.then(async () => {
      if (this.available()) await this.refreshModelCatalog();
    }).finally(() => { this.discovery = undefined; });
    if (options.models === "background-gateway") {
      // Keep the full operation joinable by Settings and sign-in. Only startup
      // inventory can return after the gateway installation has been checked.
      void discovery.models.catch((error: unknown) => {
        if (!this.closing && this.installation.authMethod === "gateway") {
          claudeBackendLog.warn("Background Claude gateway model discovery failed", { error: String(error) });
        }
      });
      await discovery.installation;
      if (this.installation.authMethod === "gateway") return;
    }
    await discovery.models;
  }

  /**
   * Writes the plugin with PwrAgent's bundled skills and returns its folder,
   * or nothing when it cannot be written: a turn never fails on it. The caller
   * tells the agent about the skills by whether a folder came back.
   */
  async prepareSkillPlugin(): Promise<string | undefined> {
    try {
      return await this.options.resolveSkillPlugin?.();
    } catch (error) {
      claudeBackendLog.warn("Could not write the PwrAgent skills plugin", { error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  private async discoverInstallation(): Promise<void> {
    const previous = this.installation;
    const wasChecked = this.installationCheckFinished;
    try {
      const env = await this.launchEnvironment();
      if (this.closing) return;
      const installation = await this.ownDiscoveryOperation(
        (this.options.inspectInstallation ?? inspectClaudeInstallation)({ env, signal: this.discoveryController.signal }),
      );
      if (this.closing) return;
      this.installation = installation;
      if (claudeHasNoPlanLimits(installation)) {
        this.clearRateLimits();
      } else {
        await this.loadRateLimits();
      }
    } finally {
      if (!this.closing) {
        this.installationCheckFinished = true;
        // Availability is useful before a gateway answers model discovery.
        if (!wasChecked || !isDeepStrictEqual(previous, this.installation)) await this.reportAuthStatus();
      }
      if (this.discovery && !this.discovery.models) this.discovery = undefined;
    }
  }

  private async waitForDiscovery(): Promise<void> {
    const discovery = this.discovery;
    if (!discovery) return;
    await discovery.installation.catch(() => {});
    // A catalog request may have joined while the installation was being checked.
    await discovery.models?.catch(() => {});
  }

  /**
   * Prompt-cache TTL tier for the active Claude sign-in: subscription accounts
   * keep prompt caches warm for 1h; API/gateway billing keeps them warm for 5m.
   * Returns undefined when auth has not been identified yet.
   */
  promptCacheTier(): "subscription" | "api" | undefined {
    if (this.installation.authStatus === "sign-in-required" || this.authObservation.expired) {
      return undefined;
    }
    if (
      this.installation.authMethod === "api-key"
      || this.installation.authMethod === "gateway"
      || this.installation.authMethod === "external"
    ) {
      return "api";
    }
    if (this.installation.authMethod === "claude-account") {
      return "subscription";
    }
    if (this.planLimits.snapshot("claude")?.plan) {
      return "subscription";
    }
    return undefined;
  }

  /** Thread execution must use the very session that confirmed the provider account. */
  factorySessionAccountId(threadId: string, model?: string): string | undefined {
    const live = this.sessions.get(threadId);
    if (!live?.query || !live.usesProviderAuth || live.closed || live.closing || live.released
      || live.controller.signal.aborted || live.accountEpoch !== this.launchEpoch
      || (model !== undefined && this.resolveWireModel(model).contextWindow !== live.config.contextWindow)
      || live.config.providerEnvRevision !== this.options.providerEnvRevision?.()) return undefined;
    const account = this.currentProviderAccount();
    return account && live.providerAccount?.accountId === account.accountId ? account.accountId : undefined;
  }

  /** Paid extra-usage state observed from the current Claude account's usage probe. */
  factoryClaudeExtraUsage(): FactoryClaudeExtraUsage | undefined {
    if (!this.available() || this.authObservation.expired) return undefined;
    const observed = this.observedExtraUsage;
    if (!observed || observed.epoch !== this.launchEpoch) return undefined;
    const account = this.currentProviderAccount();
    if (account?.accountId && observed.accountId && observed.accountId !== account.accountId) return undefined;
    return observed.extraUsage;
  }

  /** Only current SDK sessions can confirm identity. Closing the newest one cannot resurrect an older login. */
  private currentProviderAccount() {
    const latest = this.latestProviderSession && this.sessions.get(this.latestProviderSession);
    if (!latest || !latest.providerAccount || latest.controller.signal.aborted || !this.available() || this.closing || this.authObservation.expired
      || this.installation.authMethod !== "claude-account" || this.installation.authStatus !== "signed-in"
      || latest.config.providerEnvRevision !== this.options.providerEnvRevision?.()
      || latest.accountEpoch !== this.launchEpoch || latest.closed || latest.closing || latest.released) return undefined;
    const { accountId, planType } = latest.providerAccount;
    for (const live of this.sessions.values()) {
      if (!live.usesProviderAuth || live.accountEpoch !== this.launchEpoch || live.closed || live.closing || live.released) continue;
      if (live.providerAccount?.accountId !== accountId || live.providerAccount.planType !== planType) return undefined;
    }
    return { accountId, planType };
  }

  summary(startupPending = false): BackendSummary {
    const available = this.available();
    const account = available && this.currentProviderAccount();
    const hasInstallationResult = Boolean(this.installation.executable || this.installation.message);
    const discoveryPending = !hasInstallationResult && !this.installationCheckFinished
      && (startupPending || this.discovery !== undefined);
    return {
      kind: "claude", source: "builtin", label: "Claude", available,
      ...(account ? { account } : {}),
      ...(discoveryPending ? { discoveryPending: true } : {}),
      ...(hasInstallationResult ? {
        claude: this.authObservation.expired && this.installation.executable
          ? { ...this.installation, authStatus: "session-expired", authMethod: undefined }
          : { ...this.installation },
      } : {}),
      rateLimits: this.shownRateLimits(),
      unavailableReason: available ? undefined : this.installation.message,
      methods: [],
      capabilities: {
        listThreads: true, createThread: true, forkThread: true, resumeThread: true, renameThread: true,
        readThread: true, startTurn: true, interruptTurn: true, steerTurn: true,
        interruptSteerTurn: true,
        archiveThread: true, restoreThread: true, archiveWorktree: false,
        transcriptPagination: false, toolUse: true, approvalRequests: true,
        multiDirectoryThreads: true,
        // A Claude thread's review runs either on another provider or as
        // Claude Code's own /code-review in the thread.
        reviewRunMode: true,
        reviewAutoFix: true,
        reviewPullRequestSet: true,
        reviewClaudeCodeReview: true,
        // File checkpoints restore what Edit, Write, and NotebookEdit changed.
        threadRewind: { files: true, undo: true },
        // A fork resumes Claude's session at the last message of its turn.
        threadForkFromTurn: { scope: "any-turn" },
      },
      executionModes: [
        { mode: "default", label: "Default", available: true, isDefault: true },
        { mode: "auto", label: "Auto", available: true },
        { mode: "full-access", label: "Full Access", available: true },
      ],
      // Stable aliases remain usable until global discovery reports models.
      // Settings' custom model IDs follow the discovered catalog.
      launchpadOptions: { models: mergeProviderCustomModels(this.models ?? [
        { id: "sonnet", label: "Sonnet", supportsImage: true },
        { id: "opus", label: "Opus", supportsImage: true },
        { id: "haiku", label: "Haiku", supportsImage: true },
      ], this.options.readCustomModels?.()) },
    };
  }

  async signIn(): Promise<void> {
    this.options.assertOwnerAdmission?.();
    if (this.closing) throw new Error("Claude backend is closing.");
    if (!this.signInOperation) {
      const controller = new AbortController();
      this.signInController = controller;
      const op = this.runSignIn(controller).finally(() => {
        if (this.signInOperation === op) this.signInOperation = undefined;
        if (this.signInController === controller) this.signInController = undefined;
      });
      this.signInOperation = op;
    }
    await this.signInOperation;
  }

  cancelSignIn(): void {
    const controller = this.signInController;
    this.signInController = undefined;
    this.signInOperation = undefined;
    controller?.abort();
  }

  private async runSignIn(controller: AbortController): Promise<void> {
    const throwIfCancelled = (): void => {
      if (!controller.signal.aborted) return;
      const cancelled = new Error("Claude Code sign-in was cancelled.");
      cancelled.name = "AbortError";
      throw cancelled;
    };
    if (!this.installation.executable) await this.discover({ models: false });
    throwIfCancelled();
    const executable = this.installation.executable;
    if (!executable) throw new Error(CLAUDE_SETUP_INSTRUCTIONS);
    if (this.installation.gatewayUrl) {
      // `claude auth login` would start a claude.ai sign-in the gateway setting then refuses.
      throw new Error("Claude Code signs in through an LLM gateway. Sign in from Settings → AI Providers → Claude.");
    }
    const env = await this.launchEnvironment();
    throwIfCancelled();
    const signal = AbortSignal.any([this.discoveryController.signal, controller.signal]);
    await this.ownDiscoveryOperation((this.options.signInWithClaudeCode ?? signInWithClaudeCode)(
      executable, env, signal,
    ));
    throwIfCancelled();
    if (this.closing) return;
    // Older turns may still report results for the credentials this login replaced.
    this.authObservation = { sequence: ++this.authSequence, expired: false };
    // A probe started before login finished can still report the old account.
    await this.waitForDiscovery();
    throwIfCancelled();
    // A new sign-in can serve other models: read its catalog now, not at
    // the first turn.
    await this.discoverAfterSignInChange("Claude account sign-in", throwIfCancelled);
  }

  /**
   * Interactive sign-in to an LLM gateway. Claude Code runs it and keeps the
   * token; this names the gateway in Claude Code's user settings, relays its
   * questions, and re-reads the installation once it finishes.
   */
  async claudeGateway(request: ClaudeGatewayRequest): Promise<ClaudeGatewayResponse> {
    this.options.assertOwnerAdmission?.();
    if (this.closing) throw new Error("Claude backend is closing.");
    switch (request.action) {
      case "start":
        return { progress: (await this.startGatewaySignIn(String(request.url ?? ""))).progress() };
      case "wait": {
        const session = this.gatewaySession(request.id);
        return { progress: await session.wait(Number(request.after) || 0) };
      }
      case "answer": {
        const session = this.gatewaySession(request.id);
        session.answer(Number(request.revision));
        return { progress: session.progress() };
      }
      case "openBrowser": {
        const session = this.gatewaySession(request.id);
        await session.openBrowser();
        return { progress: session.progress() };
      }
      case "cancel": {
        const session = this.gatewaySignIn;
        if (session?.id === request.id) session.cancel();
        return { progress: session?.id === request.id ? session.progress() : undefined };
      }
      case "signOut":
        await this.signOutOfGateway(request.forget === true);
        return {};
      default:
        throw new Error("Unknown Claude gateway action.");
    }
  }

  private gatewaySession(id: string): ClaudeGatewaySignInSession {
    const session = this.gatewaySignIn;
    if (!session || session.id !== id) throw new Error("This gateway sign-in has ended. Start it again from Claude settings.");
    return session;
  }

  private async startGatewaySignIn(input: string): Promise<ClaudeGatewaySignInSession> {
    const url = normalizeClaudeGatewayUrl(input);
    if (!this.installation.executable) await this.discover({ models: false });
    const { executable, gatewaySignIn } = this.installation;
    if (!executable) throw new Error(CLAUDE_SETUP_INSTRUCTIONS);
    if (!gatewaySignIn) {
      throw new Error("Gateway sign-in needs Claude Code 2.1.330 or newer. Update Claude Code, then try again.");
    }
    const env = await this.launchEnvironment();
    const settingsFile = (this.options.claudeSettingsPath ?? claudeUserSettingsPath)(env);
    const previous = await writeClaudeGatewaySetting(settingsFile, url);
    this.gatewaySignIn?.cancel();
    const session = new ClaudeGatewaySignInSession({
      executable, env, url,
      openExternal: async (page) => { await this.options.openExternal?.(page); },
      spawn: this.options.spawnGatewaySignIn,
    });
    this.gatewaySignIn = session;
    const finished = session.finished.then(async (step) => {
      if (step.state !== "done") {
        // A sign-in that did not finish saves nothing: put Claude Code's
        // settings back, unless a newer sign-in has since taken over.
        if (this.gatewaySignIn === session) await restoreClaudeGatewaySettingFile(settingsFile, previous, url);
        return;
      }
      if (this.closing) return;
      // Older turns may still report results for the credentials this sign-in replaced.
      this.authObservation = { sequence: ++this.authSequence, expired: false };
      await this.waitForDiscovery();
      // The gateway serves its own models; read them before the next pick.
      await this.discoverAfterSignInChange("gateway sign-in");
    }).catch((error: unknown) => claudeBackendLog.warn("Could not refresh Claude after gateway sign-in", error));
    void this.ownDiscoveryOperation(finished);
    session.start();
    return session;
  }

  private async signOutOfGateway(forget: boolean): Promise<void> {
    this.gatewaySignIn?.cancel();
    if (!this.installation.executable) await this.discover({ models: false });
    const executable = this.installation.executable;
    if (!executable) throw new Error(CLAUDE_SETUP_INSTRUCTIONS);
    const env = await this.launchEnvironment();
    // Logout removes every Claude Code login. Run it only for a gateway
    // sign-in, so forgetting an unused gateway keeps a claude.ai login.
    if (this.installation.authMethod === "gateway") {
      await this.ownDiscoveryOperation((this.options.signOutOfClaudeCode ?? signOutOfClaudeCode)(
        executable, env, this.discoveryController.signal,
      ));
    }
    if (forget) await writeClaudeGatewaySetting((this.options.claudeSettingsPath ?? claudeUserSettingsPath)(env), undefined);
    if (this.closing) return;
    this.authObservation = { sequence: ++this.authSequence, expired: false };
    await this.waitForDiscovery();
    await this.discoverAfterSignInChange("gateway sign-out");
  }

  /**
   * Re-read the installation and the model catalog after the sign-in
   * changed. The catalog the old sign-in served is dropped first: a gateway
   * and a Claude account offer different models.
   */
  private async discoverAfterSignInChange(reason: string, throwIfCancelled?: () => void): Promise<void> {
    if (this.closing) return;
    claudeBackendLog.info("Claude sign-in changed; reading the model catalog again", { reason });
    this.launchEpoch += 1;
    this.models = undefined;
    this.sdkCatalogResolutions = undefined;
    this.nextModelRefreshAt = 0;
    try {
      await this.discover();
    } catch (error) {
      claudeBackendLog.warn("Could not read Claude models after the sign-in changed", {
        reason, error: error instanceof Error ? error.message : String(error),
      });
      // The sign-in itself succeeded; the status below still reports it.
      await this.discover({ models: false }).catch(() => {});
    }
    // A cancelled sign-in reports nothing; the caller's cancel stands.
    throwIfCancelled?.();
    if (!this.closing) await this.reportAuthStatus();
  }

  /** The Default context window setting changed: update the default row without re-probing. */
  async contextWindowChanged(): Promise<void> {
    if (this.closing || !this.installation.executable || this.installation.authStatus === "sign-in-required") return;
    const contextWindow = this.options.readContextWindow?.() ?? "1m";
    claudeBackendLog.info("Claude default context window setting changed", { contextWindow });
    if (this.verifiedModelEpoch === this.launchEpoch && this.models) {
      await this.publishModels(this.models);
      return;
    }
    if (this.modelDiscovery?.epoch === this.launchEpoch) {
      await this.modelDiscovery.promise;
      if (!this.closing && this.models) await this.publishModels(this.models);
      return;
    }
    this.nextModelRefreshAt = 0;
    await this.refreshModelCatalog();
  }

  private launchOptions(): { contextWindow?: ClaudeContextWindowPreference } {
    const contextWindow = this.options.readContextWindow?.();
    return contextWindow ? { contextWindow } : {};
  }

  private resolveTurnConfig(params: ClaudeTurnParams, session: ClaudeSession): ClaudeSessionConfig {
    const model = params.model ?? session.thread.model;
    const config = claudeSessionConfig(params, session, this.resolveWireModel(model));
    const providerEnvRevision = this.options.providerEnvRevision?.();
    if (providerEnvRevision) config.providerEnvRevision = providerEnvRevision;
    if (config.routedApiKeyId) {
      config.routedKeyRevision = this.options.routedKeyRevision?.(config.routedApiKeyId);
      if (!config.routedKeyRevision) throw new Error("The selected Claude turn key is unavailable.");
    }
    return config;
  }

  private resolveWireModel(model: string | undefined): ReturnType<typeof resolveClaudeWireModel> {
    return resolveClaudeWireModel(model, {
      sdkCatalogResolutions: this.sdkCatalogResolutions,
      defaultContextWindow: this.options.readContextWindow?.() ?? "1m",
    });
  }

  /** The environment every Claude Code launch outside a thread's turn uses. */
  private async launchEnvironment(options: { contextWindow?: ClaudeContextWindowPreference } = this.launchOptions()): Promise<NodeJS.ProcessEnv> {
    const env = claudeEnvironment(await this.options.resolveEnv?.() ?? await resolveHostSpawnEnv(), options);
    return (await this.withProviderEnvOverlay(env, false)).env;
  }

  /**
   * Add the operator's Settings environment rows. A turn refuses to start
   * when a vault key cannot be used, so it never falls back to another
   * account; helper launches use the rows that resolved.
   */
  private async withProviderEnvOverlay(
    env: NodeJS.ProcessEnv,
    strict: boolean,
  ): Promise<{ env: NodeJS.ProcessEnv; overlay?: ResolvedProviderEnvOverlay }> {
    const overlay = await this.resolveSettingsEnvOverlay(strict);
    return { env: applySettingsEnvOverlay(env, overlay), ...(overlay ? { overlay } : {}) };
  }

  private async resolveSettingsEnvOverlay(strict: boolean): Promise<ResolvedProviderEnvOverlay | undefined> {
    if (!this.options.resolveProviderEnvOverlay) return undefined;
    const resolution = await this.options.resolveProviderEnvOverlay();
    if (strict && resolution.problems.length) {
      throw new Error(`Claude environment in Settings: ${resolution.problems[0]}`);
    }
    return wholeProviderEnvOverlay(resolution, (problems) => {
      claudeBackendLog.warn("Starting a Claude helper without the Settings environment rows", { problems });
    });
  }

  /** Settings changed Claude Code's environment rows or custom models. */
  async providerEnvironmentChanged(change: { env: boolean }): Promise<void> {
    if (this.closing) return;
    if (change.env) {
      await this.waitForDiscovery();
      await this.discoverAfterSignInChange("provider environment");
      return;
    }
    await this.reportAuthStatus();
  }

  private async reportAuthStatus(): Promise<void> {
    await this.emit({ method: "backend/providerStatus/updated", params: { backend: "claude" } })
      .catch((error: unknown) => claudeBackendLog.warn("Could not publish Claude sign-in status", error));
  }

  private async requireInstallation(): Promise<ClaudeInstallation & { executable: string }> {
    // Inspection spawns the CLI three times. Reuse a usable result; an explicit
    // Settings check or startup refresh re-inspects through discover().
    if (!this.installation.executable || this.installation.authStatus === "sign-in-required") {
      await this.discover({ models: false });
    }
    const installation = this.installation;
    if (!installation.executable || installation.authStatus === "sign-in-required") {
      throw new Error(installation.message ?? CLAUDE_SETUP_INSTRUCTIONS);
    }
    return { ...installation, executable: installation.executable };
  }

  async startThread(params: {
    cwd: string; model?: string; executionMode: ThreadExecutionMode;
    linkedDirectories?: AppServerThreadSummary["linkedDirectories"];
    /**
     * A thread PwrAgent runs for its own work, such as a task monitor. Like a
     * Codex ephemeral thread, it is never listed, titled, or written to disk.
     */
    ephemeral?: { title: string };
  }): Promise<{ threadId: string }> {
    await this.requireInstallation().catch((error: unknown) => { throw new ThreadStartNotAdmittedError(error); });
    const id = randomUUID();
    const now = Date.now();
    const session: ClaudeSession = {
      cwd: params.cwd,
      thread: {
        id, source: "claude",
        title: params.ephemeral?.title ?? "Untitled thread", titleSource: params.ephemeral ? "explicit" : "fallback",
        createdAt: now, updatedAt: now, model: params.model, executionMode: params.executionMode,
        linkedDirectories: params.linkedDirectories ?? [{ id: params.cwd, kind: "local", label: path.basename(params.cwd), path: params.cwd }],
      },
      ...(params.ephemeral ? { ephemeral: true, titleGenerationAttempted: true } : {}),
    };
    if (params.ephemeral) this.store.holdEphemeral(session);
    else await this.store.save(session);
    return { threadId: id };
  }

  /**
   * A new thread that continues another's conversation. It copies the
   * source's history, and its first message resumes the source's Claude
   * session with `forkSession`, in the fork's own workspace.
   */
  async forkThread(params: {
    sourceThreadId: string; cwd: string; model?: string; executionMode: ThreadExecutionMode;
    linkedDirectories?: AppServerThreadSummary["linkedDirectories"];
  } & ClaudeForkBoundary): Promise<{ threadId: string }> {
    await this.requireInstallation();
    // A running turn's entries are unfinished, and would stay so in the fork.
    const live = this.sessions.get(params.sourceThreadId);
    if (live?.turn || this.continuing.has(params.sourceThreadId) || (!live && this.starting.has(params.sourceThreadId))) {
      throw new Error("Wait for the active Claude turn to finish before forking.");
    }
    const source = await this.store.read(params.sourceThreadId);
    // A fork that has not sent a message yet still continues its source's session.
    const forkFromSdkSessionId = source.sdkSessionId ?? source.forkFromSdkSessionId;
    if (!forkFromSdkSessionId) throw new Error("This Claude thread has no conversation to fork yet.");
    let entries = await this.store.entries(params.sourceThreadId);
    // A pending rewind point is where the source's conversation continues.
    let resumeSessionAt = source.resumeSessionAt;
    const cut = claudeForkCut(entries, { lastTurnId: params.lastTurnId, beforeTurnId: params.beforeTurnId });
    if (cut) {
      // The fork continues Claude's conversation at the last message before
      // the first prompt it leaves out, as a rewind to that prompt would.
      let point: ClaudeRewindPoint;
      try {
        point = await this.rewindPoint(
          { ...source, sdkSessionId: forkFromSdkSessionId },
          { messageId: cut.prompt.id, ...(cut.prompt.turn?.id ? { turnId: cut.prompt.turn.id } : {}) },
        );
      } catch (error) {
        if (error instanceof ClaudeRewindSessionGoneError) throw error;
        throw new Error("Claude's conversation no longer has the turn after this reply, so it cannot fork from here. "
          + "Turns from before rewind support, or before Claude compacted the conversation, cannot be forked.", { cause: error });
      }
      if (!point.keptUuid) throw new Error("Nothing comes before this turn, so there is nothing to fork.");
      resumeSessionAt = point.keptUuid;
      entries = entries.slice(0, cut.index);
    }
    const id = randomUUID();
    const now = Date.now();
    await this.store.save({
      cwd: params.cwd,
      thread: {
        id, source: "claude", title: `${source.thread.title} (fork)`, titleSource: "derived",
        createdAt: now, updatedAt: now, model: params.model ?? source.thread.model, executionMode: params.executionMode,
        linkedDirectories: params.linkedDirectories ?? [{ id: params.cwd, kind: "local", label: path.basename(params.cwd), path: params.cwd }],
      },
      forkFromSdkSessionId,
      ...(source.resetSessionIds ? { resetSessionIds: source.resetSessionIds } : {}),
      ...(resumeSessionAt ? { resumeSessionAt } : {}),
      // A fork that ends earlier resumes a shorter context, which Claude
      // measures on its first turn.
      ...(source.contextWindow && !cut ? { contextWindow: source.contextWindow } : {}),
      // The fork keeps the source's name; it never asks Claude for another.
      titleGenerationAttempted: true,
    });
    await this.store.append(id, entries);
    return { threadId: id };
  }

  async executionMode(threadId: string): Promise<ThreadExecutionMode> {
    return (await this.store.read(threadId)).thread.executionMode ?? "default";
  }

  /**
   * The approval mode the thread's open Claude process runs tools under now.
   * It follows a permission change made during the turn and a plan turn, which
   * the saved mode does not. Undefined when no process is open.
   */
  liveExecutionMode(threadId: string): ThreadExecutionMode | undefined {
    const mode = this.livePermissionMode(threadId);
    return mode ? threadExecutionModeForClaudePermission(mode) : undefined;
  }

  /** Keep plan distinct for callers that must refuse writes rather than ask. */
  livePermissionMode(threadId: string): Options["permissionMode"] {
    return this.sessions.get(threadId)?.config.permissionMode;
  }

  /** Resolve a Claude model alias (such as `opus`, `opus[1m]`, or `opus[200k]`) via the live SDK catalog. */
  resolveKnownModel(model: string | undefined): string | undefined {
    const trimmed = model?.trim();
    if (!trimmed) return undefined;
    if (trimmed.includes(",")) {
      const resolvedParts = trimmed
        .split(",")
        .map((part) => this.resolveKnownModel(part))
        .filter((part): part is string => Boolean(part));
      return resolvedParts.length > 0 ? resolvedParts.join(", ") : undefined;
    }
    let current = trimmed;
    const visited = new Set<string>();
    while (visited.size < 8) {
      const normalized = current.trim();
      if (!normalized) return undefined;
      const lower = normalized.toLowerCase();
      if (visited.has(lower)) break;
      visited.add(lower);
      const bare = normalized.replace(/\[(?:1m|200k)\]$/i, "").trim();
      const next = this.sdkCatalogResolutions?.get(lower)
        ?? (bare ? this.sdkCatalogResolutions?.get(bare.toLowerCase()) : undefined);
      const nextTrimmed = next?.trim();
      if (!nextTrimmed || visited.has(nextTrimmed.toLowerCase())) {
        current = nextTrimmed || normalized;
        break;
      }
      current = nextTrimmed;
    }
    const finalModel = current.replace(/\[(?:1m|200k)\]$/i, "").trim();
    if (!finalModel || finalModel.toLowerCase() === "default") return undefined;
    return finalModel;
  }

  /** The resolved model for an active Claude session, used before its first usage row lands. */
  liveResolvedModel(threadId: string): string | undefined {
    const live = this.sessions.get(threadId);
    if (!live) return undefined;
    const explicit = live.config.model ?? live.session.thread.model;
    return this.resolveKnownModel(explicit?.trim() || "default");
  }

  /** See `ClaudeSessionStore.changeToken`. */
  async archiveCleanupChangeToken(): Promise<string> {
    return await this.store.changeToken();
  }

  async listThreads(params: { archived?: boolean; filter?: string; requireComplete?: boolean } = {}): Promise<AppServerThreadSummary[]> {
    const filter = params.filter?.toLowerCase();
    return (await this.store.list({ requireComplete: params.requireComplete })).map((session) => this.threadSummary(session))
      .filter((thread) => Boolean(thread.archivedAt) === Boolean(params.archived)
        && (!filter || thread.title.toLowerCase().includes(filter) || thread.id.includes(filter)));
  }

  async readSubthreadOrderSummaries(ids: ReadonlySet<string>, preserveListingOrder = false): Promise<AppServerThreadSummary[]> {
    const sessions = await Promise.all([...ids].map((id) => this.store.readListedSession(id)));
    const summaries = sessions.flatMap((session) =>
      session && !session.thread.archivedAt ? [this.threadSummary(session)] : []);
    // Stable tray sort and ordered legacy handoff repair can both depend on
    // the metadata listing order. Only those cases need the full listing.
    if (preserveListingOrder || new Set(summaries.map((thread) => thread.createdAt ?? 0)).size < summaries.length) {
      const byId = new Map(summaries.map((thread) => [thread.id, thread]));
      const ordered = (await this.listThreads()).flatMap(({ id }) => {
        const thread = byId.get(id);
        return thread ? [thread] : [];
      });
      if (ordered.length !== summaries.length) {
        throw new Error("The owning group changed while discovering its children. Try the move again.");
      }
      return ordered;
    }
    return summaries;
  }

  /** One stored thread, as listThreads reports it, or undefined when its
   * metadata is gone or unreadable. */
  async readThreadSummary(threadId: string, options?: { requireComplete?: boolean }): Promise<AppServerThreadSummary | undefined> {
    try {
      return this.threadSummary(await this.store.read(threadId));
    } catch (error) {
      if (options?.requireComplete && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  }

  /** One listed durable thread, matching `listThreads()` membership without scanning every file. */
  async readListedThreadSummary(threadId: string): Promise<AppServerThreadSummary | undefined> {
    const session = await this.store.readListedSession(threadId);
    return session ? this.threadSummary(session) : undefined;
  }

  private threadDeletionBusy(threadId: string): boolean {
    return this.sessions.has(threadId) || this.starting.has(threadId) || this.continuing.has(threadId)
      || this.rewinding.has(threadId) || this.rewindQueries.has(threadId)
      || this.recovering.has(threadId);
  }

  /** Only a missing metadata file confirms absence; unreadable state retains recovery material. */
  async confirmThreadAbsent(threadId: string): Promise<boolean> {
    return await this.store.withMutation(threadId, async () => {
      if (this.threadDeletionBusy(threadId)) return false;
      try { await this.store.read(threadId); return false; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (this.threadDeletionBusy(threadId)) return false;
      await this.store.delete(threadId);
      return true;
    });
  }

  /** The registry owns retention, checkout ownership and lifecycle admission. */
  async deleteThread(threadId: string): Promise<void> {
    await this.store.withMutation(threadId, async () => {
      if (this.threadDeletionBusy(threadId)) throw new Error("Claude is still using this thread.");
      const session = await this.store.read(threadId);
      if (session.thread.archivedAt === undefined) throw new Error("Archive this Claude thread before deleting it.");
      if (this.threadDeletionBusy(threadId)) throw new Error("Claude is still using this thread.");
      await this.store.delete(threadId);
    });
    await this.emit({ method: "thread/deleted", params: { threadId } });
  }

  private threadSummary(session: ClaudeSession): AppServerThreadSummary {
    return projectClaudeSessionThread(session, Boolean(this.sessions.get(session.thread.id)?.turn));
  }

  /**
   * Ends an ephemeral thread. Its process exits after every settled turn, and
   * a monitor may still need a recovery turn, so its owner ends it instead.
   * A process kept open for a background task, such as a monitor's watcher,
   * ends now, or with the turn that is running.
   */
  releaseEphemeralThread(threadId: string): void {
    this.store.forgetEphemeral(threadId);
    const live = this.sessions.get(threadId);
    if (!live) return;
    live.released = true;
    if (!live.turn) live.wake.wake();
  }

  /** Wake the query's normal idle exit once any task follow-up has settled. */
  releaseIdleSession(threadId: string): void {
    const live = this.sessions.get(threadId);
    if (!live || live.closing || live.released || this.hasActiveOperation(threadId) || !this.sessionSettled(live)) return;
    live.wake.wake();
  }

  async readHistoryTail(request: TailRequest): Promise<TailResult> {
    checkTailBounds(request);
    const { threadId, signal } = request;
    await this.store.read(threadId);
    signal.throwIfAborted();
    const live = this.sessions.get(threadId);
    const turn = live?.turn;
    const saved = turn?.savedEntries.size;
    const history = await this.store.transcript(threadId);
    signal.throwIfAborted();
    if (this.sessions.get(threadId) !== live || live?.turn !== turn || turn?.savedEntries.size !== saved) {
      return { kind: "unavailable", reason: "changed" };
    }
    // A live revision overrides its persisted row by ID. Only rows not
    // yet appended need ordering here. During an incomplete append the
    // streamed set may not account for a new tool or prompt yet.
    let pending: string[] = [];
    if (turn) {
      if (turn.entries.size <= tailMaxItems) pending = [...turn.entries.keys()];
      else {
        if (turn.unsavedStreamedIds.size > tailMaxItems) return { kind: "unavailable", reason: "busy" };
        pending = [...turn.unsavedStreamedIds].filter(id => turn.entries.has(id) && !turn.savedEntries.has(id));
        if (turn.savedEntries.size + pending.length !== turn.entries.size) return { kind: "unavailable", reason: "busy" };
      }
    }
    return history.tail(request, pending, id => live?.toolRows.get(id)?.entry ?? turn?.entries.get(id), row => {
      // Only the turn status is exposed. Do not settle every tool detail.
      if (row.turn?.status !== "in_progress" || row.turn.id === turn?.turnId) return row;
      return { ...row, turn: this.recentTurnEnds.get(row.turn.id) ?? { ...row.turn, status: "interrupted" } };
    });
  }

  async readThread(threadId: string, options?: Pick<AppServerReadThreadRequest, "before" | "includeTurns" | "limit"> & {
    importReviews?: (entries: AppServerThreadReviewEntry[]) => readonly string[] | void;
  }): Promise<AppServerThreadReplay> {
    const session = await this.store.read(threadId);
    // Status probes (including remote messaging admission) do not need to
    // open the transcript, even on the first observation after a restart.
    if (options?.includeTurns === false || (options?.limit === 0 && options.before === undefined)) {
      const live = this.sessions.get(threadId);
      return pageNormalizedReplay({
        ...claudeReplay([], live?.turn ? "active" : "idle"),
        contextWindow: live?.contextWindow ?? session.contextWindow,
      }, options);
    }
    // A task row can finish, and leave its session, while history is read.
    const taskRows = [...this.sessions.get(threadId)?.toolRows.values() ?? []];
    const history = await this.store.transcript(threadId);
    if (options?.before === undefined && options?.importReviews) history.importReviews(options.importReviews);

    const live = this.sessions.get(threadId);
    const liveEntries = new Map(live?.turn?.entries);
    // A task row that outlived its turn changes after that turn was saved.
    for (const { entry } of [...taskRows, ...live?.toolRows.values() ?? []]) liveEntries.set(entry.id, entry);
    const status = live?.turn ? "active" : "idle";
    const settle = (rows: AppServerThreadEntry[]) => rows.map((entry) => liveEntries.has(entry.id)
      ? entry : settleClaudeEntry(entry, live?.turn?.turnId, this.recentTurnEnds));
    const contextWindow = live?.contextWindow ?? session.contextWindow;
    const page = history.page(options ?? {}, liveEntries);
    if (!page || page.unresolvedCursor) {
      const rows = await withRetainedFilePaths(settle(page?.entries ?? history.entries()), { backend: "claude", threadId });
      const entries = new Map(rows.map((entry) => [entry.id, entry]));
      if (!page) for (const entry of liveEntries.values()) entries.set(entry.id, entry);
      return pageNormalizedReplay(
        { ...claudeReplay(groupClaudeActivities([...entries.values()]), status), contextWindow },
        { ...options, backend: "claude", threadId },
      );
    }
    const entries = groupClaudeActivities(await withRetainedFilePaths(settle(page.entries), { backend: "claude", threadId }));
    const replay = { ...claudeReplay(entries, status), contextWindow };
    if (options?.limit === undefined && options?.before === undefined) return replay;
    return replayWithEntries(replay, entries, mintEntryCursorPagination(
      entries, page.hasOlderEntries, (entry) => !isOverlayOwnedTranscriptEntry(entry),
    ));
  }

  /**
   * O(1) lookup of one reasoning entry for targeted deferred-body hydration
   * (`display.resource === "reasoning"`), avoiding full-thread replay assembly,
   * activity grouping, and SQLite origin queries when expanding a thought.
   */
  async readReasoningEntry(
    threadId: string,
    entryId: string,
    turnId?: string,
  ): Promise<AppServerThreadReasoningEntry | undefined> {
    const liveEntry = this.sessions.get(threadId)?.turn?.entries.get(entryId);
    const saved = liveEntry ? undefined : (await this.store.transcript(threadId)).entryById(entryId);
    const live = this.sessions.get(threadId);
    const candidate = liveEntry ?? (saved && settleClaudeEntry(saved, live?.turn?.turnId, this.recentTurnEnds));
    if (candidate?.type !== "reasoning") return undefined;
    if (turnId && candidate.turn?.id !== turnId) return undefined;
    return candidate;
  }

  /**
   * One sub-agent's transcript. Claude Code saves each sub-agent's
   * conversation beside its parent's session, under the task's id, and the
   * parent's live stream carries none of it, so it is read back from there.
   */
  async readSubAgentTranscript(threadId: string, taskId: string): Promise<AppServerThreadReplay> {
    const session = await this.store.read(threadId);
    // A sub-agent from before the thread continued in a new session, or
    // before a fork, lives under that earlier session.
    const sessionIds = [...new Set([
      session.sdkSessionId,
      ...session.resetSessionIds ?? [],
      ...(session.sessionRestarts ?? []).map((restart) => restart.previousSdkSessionId).reverse(),
      session.forkFromSdkSessionId,
    ].filter((id): id is string => Boolean(id)))];
    const dir = session.sdkSessionDir ?? session.cwd;
    // A running transcript is read again every few seconds. Read straight
    // from where it was found, rather than searching again.
    const key = `${threadId}:${taskId}`;
    const known = this.subAgentTranscriptSources.get(key);
    const candidates = known && sessionIds.includes(known.sessionId)
      ? [known]
      : sessionIds.flatMap((sessionId) => [{ sessionId, dir }, { sessionId, dir: undefined }]);
    const messages = await this.withSessionReader(session.cwd, async (reader) => {
      for (const candidate of candidates) {
        // A session written before a move sits under another project folder.
        const found = await reader.getSubagentMessages(candidate.sessionId, taskId,
          candidate.dir ? { dir: candidate.dir } : undefined);
        if (found.length > 0) {
          this.subAgentTranscriptSources.set(key, candidate);
          return found;
        }
      }
      return [];
    });
    if (messages.length === 0) {
      this.subAgentTranscriptSources.delete(key);
      throw new Error("Claude Code has no saved conversation for this sub-agent.");
    }
    const running = this.runsTask(threadId, taskId);
    return claudeReplay(claudeSubAgentTranscriptEntries(messages, { running }), running ? "active" : "idle");
  }

  async renameThread(threadId: string, name: string): Promise<{ threadId: string }> {
    await this.store.withMetadataMutation(threadId, async () => {
      const session = await this.store.read(threadId);
      session.thread.title = name.trim();
      session.thread.titleSource = "explicit";
      await this.store.save(session);
    });
    return { threadId };
  }

  async setArchived(
    threadId: string,
    archived: boolean,
    options?: { expectedSdkSessionId?: string },
  ): Promise<boolean> {
    const live = this.sessions.get(threadId);
    if (archived && options?.expectedSdkSessionId !== undefined) {
      if (this.recovering.has(threadId)) {
        return false;
      }
      if (
        live
        && (
          live.session.ephemeral
          || live.session.thread.archivedAt !== undefined
          || live.session.sdkSessionId !== options.expectedSdkSessionId
        )
      ) {
        return false;
      }
    } else if (this.recovering.has(threadId)) {
      throw new Error("Wait for Claude to finish with this thread first.");
    }
    // A fired wake runs Claude before its init opens the desktop turn.
    if (live?.turn || (live?.sessionState !== undefined && live.sessionState !== "idle")) {
      throw new Error("Interrupt the active Claude turn before archiving.");
    }
    if (live && (!archived || this.hasRunningTasks(live) || !live.sessionWakes.hasPending())) {
      throw new Error("Stop Claude's background tasks before archiving.");
    }
    // Only Claude's own scheduled wakes keep this process; archiving ends them.
    if (live) await this.closeSession(live);
    return await this.store.withMutation(threadId, async () => {
      const session = await this.store.read(threadId);
      if (archived && options?.expectedSdkSessionId !== undefined) {
        if (
          this.recovering.has(threadId)
          || session.ephemeral
          || session.thread.archivedAt !== undefined
          || session.sdkSessionId !== options.expectedSdkSessionId
        ) {
          return false;
        }
      }
      session.thread.archivedAt = archived ? Date.now() : undefined;
      await this.store.save(session);
      return true;
    });
  }

  /**
   * Throws when the thread cannot change folders now. A move relaunches
   * Claude in the new folder, and closing the old process ends its tasks.
   * Check before moving any files, so a refusal leaves everything in place.
   */
  assertWorkspaceMovable(threadId: string): void {
    if (this.rewinding.has(threadId) || this.rewindQueries.has(threadId)) {
      throw new Error("Claude is rewinding this thread. Try again when it finishes.");
    }
    const live = this.sessions.get(threadId);
    if (live?.turn || this.continuing.has(threadId) || (!live && this.starting.has(threadId))) {
      throw new Error("Wait for the active Claude turn to finish before moving this thread.");
    }
    if (live && this.hasRunningTasks(live)) {
      throw new Error("Stop Claude's background tasks before moving this thread.");
    }
  }

  /**
   * Continue the thread in another folder. The next turn resumes the same
   * Claude session there: the conversation carries over, and Claude's tools
   * and environment use the new folder. Claude keeps the session file under
   * the folder that created it, which `sdkSessionDir` records.
   */
  async moveWorkspace(params: {
    threadId: string; cwd: string; linkedDirectory: LinkedDirectorySummary;
  }): Promise<void> {
    this.assertWorkspaceMovable(params.threadId);
    const live = this.sessions.get(params.threadId);
    // An idle process keeps its launch folder; the next turn relaunches.
    if (live) await this.closeSession(live);
    await this.store.withMetadataMutation(params.threadId, async () => {
      const session = await this.store.read(params.threadId);
      const previous = path.resolve(session.cwd);
      // Replace the directory the thread worked in; keep its other links.
      const others = session.thread.linkedDirectories.filter((directory) => {
        const activePath = directory.kind === "worktree" ? directory.worktreePath ?? directory.path : directory.path;
        return !activePath || path.resolve(activePath) !== previous;
      });
      // The session file stays under the folder that created it.
      if (session.sdkSessionId && !session.sdkSessionDir) session.sdkSessionDir = session.cwd;
      session.cwd = params.cwd;
      session.thread.linkedDirectories = [params.linkedDirectory, ...others];
      session.thread.updatedAt = Date.now();
      await this.store.save(session);
    });
  }

  async setExecutionMode(threadId: string, mode: ThreadExecutionMode): Promise<void> {
    // Relaunching at the next turn applies the mode through the SDK. During a
    // live turn use its control API and wait for acknowledgement before saving.
    const live = this.sessions.get(threadId);
    if (live && !live.query) throw new ClaudeTurnActiveError("Claude is starting. Wait for the turn to start before changing permissions.");
    if (live?.query) {
      const permissionMode = claudePermissionMode(mode);
      await live.query.setPermissionMode(permissionMode);
      live.config.permissionMode = permissionMode;
    }
    await this.store.withMetadataMutation(threadId, async () => {
      const session = await this.store.read(threadId);
      session.thread.executionMode = mode;
      await this.store.save(session);
    });
  }

  isSessionCompacting(threadId: string): boolean {
    const turn = this.sessions.get(threadId)?.turn;
    return turn?.isCompactCommand === true || turn?.sdkCompacting === true;
  }

  private releaseSdkCompaction(threadId: string, turn: RunningTurn | undefined): void {
    if (!turn?.sdkCompacting) return;
    turn.sdkCompacting = false;
    if (!turn.isCompactCommand) this.options.onCompactionReleased?.(threadId);
  }

  async startTurn(params: ClaudeTurnParams & {
    /**
     * Runs when the session the turn joins closes, which can be turns later.
     * Always consumed, including when the turn does not start.
     */
    onSessionClosed?: () => void;
  }): Promise<ClaudeTurnStart> {
    const { onSessionClosed, ...turnParams } = params;
    const carriedReleases: (() => void)[] = [];
    const starting = this.startTurnInSession(turnParams, carriedReleases);
    this.turnStarts.add(starting);
    try {
      return await starting;
    } catch (error) {
      // Archive only after startTurnInSession has released its admission guard.
      if (error instanceof ClaudeStartupSessionGoneError) {
        await this.notifyOwnSessionGone({ threadId: params.threadId, sdkSessionId: error.sdkSessionId, source: "resume" });
      }
      throw error;
    } finally {
      this.turnStarts.delete(starting);
      // A live session uses the thread's MCP grants, so it keeps them too.
      if (onSessionClosed) this.releaseWithSession(params.threadId, onSessionClosed);
      for (const release of carriedReleases) this.releaseWithSession(params.threadId, release);
    }
  }

  private releaseWithSession(threadId: string, release: () => void): void {
    const live = this.sessions.get(threadId);
    if (live && !live.closed) live.onClosed.push(release);
    else release();
  }

  private assertFactorySession(params: ClaudeTurnParams, live?: LiveSession, sending = false): void {
    if (params.factoryAccountId === undefined) return;
    const { threadId, model, reasoningEffort } = params;
    if (!live || !model || live !== this.sessions.get(threadId)
      || params.factoryAccountId !== this.factorySessionAccountId(threadId, model)
      || (reasoningEffort !== undefined && !CLAUDE_EFFORTS.has(reasoningEffort))
      || (sending && (live.config.model !== model || live.config.effort !== reasoningEffort
        || live.config.wireModel !== this.resolveWireModel(model).wireModel))) {
      throw new Error("Factory requires the same live Claude session, account and model settings.");
    }
  }

  private async startTurnInSession(
    params: ClaudeTurnParams,
    carriedReleases: (() => void)[],
  ): Promise<ClaudeTurnStart> {
    if (this.closing) throw new Error("Claude backend is closing.");
    if (this.rewinding.has(params.threadId)) {
      throw new ClaudeTurnActiveError("Claude is rewinding this thread.");
    }
    if (this.continuing.has(params.threadId)) {
      throw new ClaudeTurnActiveError("A Claude turn is already active for this thread.");
    }
    const admitted = this.sessions.get(params.threadId);
    this.assertFactorySession(params, admitted);
    this.continuing.add(params.threadId);
    try {
      for (;;) {
        if (this.closing) throw new Error("Claude backend is closing.");
        if (this.rewinding.has(params.threadId)) {
          throw new ClaudeTurnActiveError("Claude is rewinding this thread.");
        }
        this.assertFactorySession(params, admitted);
        const control = this.rewindQueries.get(params.threadId);
        if (control) {
          await control;
          continue;
        }
        const live = this.sessions.get(params.threadId);
        if (live?.turn || (!live && this.starting.has(params.threadId))) {
          throw new ClaudeTurnActiveError("A Claude turn is already active for this thread.");
        }
        if (!live) return await this.startSession(params);
        if (live.closing) {
          await live.done;
          continue;
        }
        const started = await this.continueSession(live, params, carriedReleases);
        if (started) return started;
      }
    } finally {
      this.continuing.delete(params.threadId);
    }
  }

  jobMonitorCreationEnabledForTurn(threadId: string, turnId: string): boolean | undefined {
    const live = this.sessions.get(threadId);
    if (live?.turn?.turnId === turnId) {
      const listed = live.config.jobMonitorCreationEnabled;
      return listed === "unverified" ? false : listed;
    }
    return undefined;
  }

  /** Launch a query for the thread, with this turn's message as its prompt. */
  private async startSession(params: ClaudeTurnParams): Promise<ClaudeTurnStart> {
    const { threadId } = params;
    const controller = new AbortController();
    this.starting.set(threadId, controller);
    const turn = claudeTurn(threadId, ++this.authSequence);
    if (params.isCompactCommand === true || isClaudeCompactTurnInput(params.input)) {
      turn.isCompactCommand = true;
    }
    let live: LiveSession | undefined;
    try {
      const { executable, version } = await this.requireInstallation();
      const startQuery = this.options.query ?? (await loadClaudeAgentSdk()).query;
      const session = await this.store.read(threadId);
      if (session.thread.archivedAt) throw new Error("Restore this Claude thread before sending a message.");
      const prompted = await claudeInput(this.claudePrompt(session.cwd, params.input));
      // After a deleted session, the new one opens with the thread's own
      // record of the conversation. Read before this turn's message joins it.
      const primer = session.primerPending && !session.ephemeral && !session.sdkSessionId && !session.forkFromSdkSessionId
        ? buildClaudeSessionPrimer(await this.store.entries(threadId))
        : undefined;
      const content: SDKUserMessage["message"]["content"] = !primer ? prompted
        : [{ type: "text", text: primer }, ...typeof prompted === "string" ? [{ type: "text" as const, text: prompted }] : prompted];
      controller.signal.throwIfAborted();
      const current: LiveSession = live = {
        session, controller, input: new ClaudeInputStream(), inputWrites: Promise.resolve(),
        config: this.resolveTurnConfig(params, session), turn, lastTurnId: turn.turnId, onClosed: [],
        tasks: new ClaudeTaskTracker(), publishedTasks: [], publishedTaskKey: "[]", recordedSubAgentKeys: new Map(), publishedActivities: new Map(), toolRows: new Map(), launchedToolUseIds: new Set(), detachedToolUseIds: new Set(), taskTurnIds: new Map(),
        sessionWakes: new ClaudeSessionWakeTracker(), publishedWakeKey: "[]",
        messageSeq: 0, lastResultSeq: 0, lastActivitySeq: 0, lastNotificationSeq: 0, heldSelfStarts: 0,
        wake: claudeWakeSignal(), stderr: "",
        accountChecked: settledSignal(), accountEpoch: this.launchEpoch,
      };
      this.starting.delete(threadId);
      this.sessions.set(threadId, current);
      await this.beginTurn(current, turn, session, params.input, params.messageOrigin);
      const { config } = current;
      // The environment's toolchain (PATH, NVM_DIR, …) reaches every command
      // Claude runs, as it does for Codex and ACP threads. A host-managed
      // CLAUDE_ENV_FILE runs after Claude's shell snapshot so lazy version-manager
      // shell functions and login-shell PATH reordering cannot override it.
      const providerEnv = await this.options.resolveEnv?.() ?? await resolveHostSpawnEnv();
      const overlay = await this.resolveSettingsEnvOverlay(true);
      const claudeEnvFile = createClaudeEnvFile(config.shellEnvironment, {
        inheritedEnvFile: providerEnv.CLAUDE_ENV_FILE,
        // Claude Code's scrub keeps GITHUB_TOKEN and any name it does not
        // read as a credential, so the commands it runs unset every vault row.
        unsetNames: overlay?.secretNames,
      });
      current.envFileCleanup = claudeEnvFile?.cleanup;
      if (!claudeEnvFile && overlay?.secretNames.length && process.platform !== "win32") {
        throw new Error("Claude environment in Settings: could not prepare the environment that keeps vault keys out of Claude's commands.");
      }
      const filteredTurnShellEnv = filterClaudeTurnShellEnvironment(config.shellEnvironment);
      const env = applySettingsEnvOverlay(claudeEnvironment({
        ...providerEnv,
        ...filteredTurnShellEnv,
        ...(claudeEnvFile ? { CLAUDE_ENV_FILE: claudeEnvFile.filePath } : {}),
        PWRAGENT_BACKEND: "claude",
        PWRAGENT_THREAD_ID: threadId,
        [AGENT_CLI_ENV]: "claude",
      }, { contextWindow: config.contextWindow }), overlay);
      if (overlay?.hasSecrets) current.redactSecrets = (text) => overlay.redact(text);
      controller.signal.throwIfAborted();
      current.titleEnv = claudeSessionReadEnv(env, session.cwd);
      // Only the account the Settings sign-in can reach may affect its status.
      const configDir = env.CLAUDE_CONFIG_DIR;
      const signInConfigDir = providerEnv.CLAUDE_CONFIG_DIR;
      const sameConfigDir = configDir && signInConfigDir
        ? path.resolve(session.cwd, configDir) === path.resolve(homedir(), signInConfigDir)
        : configDir === signInConfigDir;
      const overlayChangesAuth = overlay?.names.some((name) => CLAUDE_AUTH_CHANGING_ENV_NAMES.has(name.toUpperCase())) ?? false;
      current.usesProviderAuth = !config.routedApiKeyId && !overlayChangesAuth && sameConfigDir
        && env.ANTHROPIC_PROFILE === providerEnv.ANTHROPIC_PROFILE
        && env.HOME === providerEnv.HOME && env.USERPROFILE === providerEnv.USERPROFILE;
      if (current.usesProviderAuth && current.accountEpoch === this.launchEpoch) this.latestProviderSession = threadId;
      const initializeMcp = supportsClaudeMcpInitialize(version);
      // The native handoff is verified for direct Mach-O launches through
      // our SDK hook. Script launchers and injected drivers retain HTTP.
      const registerOwnedMcp = process.platform === "darwin" && !this.options.query && params.registerOwnedMcp
        && config.mcpServers?.[PWRAGENT_TOOL_NAMESPACE] && await isClaudeMachOExecutable(executable)
        ? params.registerOwnedMcp : undefined;
      let ownedChild: ChildProcess | undefined;
      // The thread id names its first SDK session. A rewind past the first
      // prompt leaves the thread with no session to resume, and that id is
      // taken, so the next session gets its own.
      // An ephemeral session has no file to resume, so each launch starts fresh.
      // A deleted session's id may still be Claude's: never reuse it.
      const freshSdkSessionId = session.rewinds?.length || session.sessionRestarts?.length || session.awaitingResetInit || session.ephemeral
        ? randomUUID() : threadId;
      const resumedSdkSessionId = session.ephemeral ? undefined : session.sdkSessionId ?? session.forkFromSdkSessionId;
      if (resumedSdkSessionId) current.resumed = { sdkSessionId: resumedSdkSessionId, fork: !session.sdkSessionId };
      // The SDK gets a private environment. Title helpers, discovery, shell
      // snapshots and session metadata must never inherit a routed key.
      let launchEnv = env;
      if (config.routedApiKeyId) {
        if (this.installation.authMethod === "gateway" || env.ANTHROPIC_BASE_URL
          || env.CLAUDE_CODE_USE_BEDROCK || env.CLAUDE_CODE_USE_VERTEX || env.CLAUDE_CODE_USE_FOUNDRY) {
          throw new Error("Claude turn keys require the first-party Anthropic endpoint.");
        }
        const key = await this.options.resolveRoutedKey?.(config.routedApiKeyId).catch(() => undefined);
        if (!key || config.routedKeyRevision !== this.options.routedKeyRevision?.(config.routedApiKeyId)) {
          throw new Error("The selected Claude turn key is unavailable.");
        }
        launchEnv = {
          ...env, ANTHROPIC_BASE_URL: "https://api.anthropic.com",
          ANTHROPIC_API_KEY: key, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
        };
      }
      const sdkOptions: Options = {
        ...claudeHarnessOptions(executable, launchEnv, registerOwnedMcp ? {
          closing: () => controller.signal.aborted,
          spawned: (child) => { ownedChild = child; },
        } : undefined),
        ...(config.skillPlugin ? { plugins: [{ type: "local", path: config.skillPlugin }] } : {}),
        cwd: session.cwd,
        ...(resumedSdkSessionId
          ? {
            resume: resumedSdkSessionId,
            ...(session.resumeSessionAt ? { resumeSessionAt: session.resumeSessionAt } : {}),
            // A fork continues the source's conversation in a session of its own.
            ...(session.sdkSessionId ? {} : { forkSession: true }),
          }
          : { sessionId: freshSdkSessionId }),
        // Checkpoints each prompt's files, so a rewind can restore them.
        enableFileCheckpointing: !session.ephemeral,
        systemPrompt: { type: "preset", preset: "claude_code", ...(config.instructions ? { append: config.instructions } : {}) },
        persistSession: !session.ephemeral,
        ...(session.thread.titleSource === "explicit" ? { title: session.thread.title } : {}),
        includePartialMessages: true,
        permissionMode: config.permissionMode,
        // Enables an explicit Full Access selection through setPermissionMode;
        // the current permissionMode still governs every tool invocation.
        allowDangerouslySkipPermissions: true,
        model: config.wireModel,
        ...(config.effort ? { effort: config.effort } : {}),
        // Newer models default thinking display to "omitted": blocks arrive
        // with no text and the transcript shows an empty "Thinking…". Ask
        // for summaries, which bill the same. Only the display is set, so
        // Claude Code still chooses whether and how much to think.
        ...(supportsClaudeThinkingDisplay(version) ? { extraArgs: { "thinking-display": "summarized" } } : {}),
        abortController: controller,
        stderr: (data) => {
          const tail = current.stderr + data;
          current.stderr = (current.redactSecrets?.(tail) ?? tail).slice(-MAX_TURN_STDERR_LENGTH);
        },
        ...(initializeMcp && !registerOwnedMcp ? { mcpServers: config.mcpServers, mcpServersDelivery: "initialize" } : {}),
        ...(config.strictMcpConfig ? { strictMcpConfig: true } : {}),
        // PwrAgent's gateway and forge policy ask for their own calls, so Claude
        // does not ask first.
        ...(config.allowedTools.length ? { allowedTools: config.allowedTools } : {}),
        ...(config.additionalDirectories.length ? { additionalDirectories: config.additionalDirectories } : {}),
        canUseTool: createClaudePermissionHandler({
          threadId, turnId: () => current.turn?.turnId ?? current.lastTurnId,
          planTurn: () => current.config.permissionMode === "plan",
          mcpKey: () => current.config.mcpKey,
          resolveOriginalBashCommand: this.options.tokenMiser
            ? (toolUseId) => this.options.tokenMiser?.getOriginalBashCommand(threadId, toolUseId)
            : undefined,
          onToolDenied: this.options.tokenMiser
            ? (toolUseId) => { void this.options.tokenMiser?.discardBashCommand(threadId, toolUseId).catch(() => {}); }
            : undefined,
          describeSubAgent: (agentId) => current.tasks.describeSubAgent(agentId),
          request: this.options.request,
          cancelRequest: (requestId, turnId) => this.options.cancelRequest(threadId, turnId, requestId),
        }),
        onElicitation: createClaudeElicitationHandler({
          threadId, turnId: () => current.turn?.turnId ?? current.lastTurnId,
          request: this.options.request,
          cancelRequest: (requestId, turnId) => this.options.cancelRequest(threadId, turnId, requestId),
        }),
        // A findings report that leaves findings skipped tells the agent they are still open.
        // A CI wait or polling loop is pointed at PwrAgent's PR watch and monitors.
        // Claude's own wake-ups and crons keep this process, which runs them, open.
        // A lock holds a turn Claude starts on its own until the thread is unlocked.
        hooks: mergeClaudeHooks(
          claudeSelfStartedTurnHooks(
            async (input) => await this.holdSelfStartedTurn(current, input),
            params.readAgentMemory,
          ),
          claudeTokenMiserHooks(this.options.tokenMiser ? {
            isAutoPermissionMode: () => current.config.permissionMode === "auto",
            hasPendingBashSlot: (toolUseId) =>
              this.options.tokenMiser?.getOriginalBashCommand(threadId, toolUseId) !== undefined,
            prepareBashCommand: async (request) => {
              const turnId = current.turn?.turnId;
              if (!turnId) return undefined;
              return await this.options.tokenMiser!.prepareBashCommand({
                ...request,
                threadId,
                turnId,
              });
            },
            confirmBashCompletion: async (request) => {
              await this.options.tokenMiser!.confirmBashCompletion({
                ...request,
                threadId,
              });
            },
            reducePostToolUseOutput: async (request) => {
              const turnId = current.turn?.turnId;
              if (!turnId) return undefined;
              return await this.options.tokenMiser!.reducePostToolUseOutput({
                ...request,
                threadId,
                turnId,
              });
            },
          } : undefined),
          claudeReportFindingsHooks(),
          claudeMonitorSuggestionHooks(async (request) => {
            const turnId = current.turn?.turnId;
            return turnId ? await this.options.suggestMonitorJob?.({ ...request, threadId, turnId }) : undefined;
          }),
          claudeSessionWakeHooks({
            toolResult: (toolName, toolInput, response) => {
              current.sessionWakes.applyToolResult(toolName, toolInput, response, current.turn?.turnId ?? current.lastTurnId);
              void this.publishSessionWakes(current).catch(() => {});
            },
            turnEnded: (crons) => {
              current.sessionWakes.replace(crons, current.turn?.turnId ?? current.lastTurnId);
              void this.publishSessionWakes(current).catch(() => {});
            },
          }),
        ),
      };
      let releasePrompt!: () => void;
      const promptReady = new Promise<void>((resolve) => { releasePrompt = resolve; });
      let promptAccepted = false;
      const input = current.input;
      async function* prompt(): AsyncIterable<SDKUserMessage> {
        await promptReady;
        if (!promptAccepted || controller.signal.aborted) return;
        // The turn id doubles as the prompt's UUID, which a rewind targets.
        yield { type: "user", uuid: claudePromptUuid(turn), parent_tool_use_id: null,
          session_id: session.sdkSessionId ?? session.forkFromSdkSessionId ?? freshSdkSessionId,
          message: { role: "user", content } };
        yield* input;
      }
      this.options.assertOwnerAdmission?.();
      current.query = startQuery({ prompt: prompt(), options: sdkOptions });
      // Older PwrAgent metadata has no cost baseline. Read the official
      // session totals before releasing the prompt, so this turn cannot race
      // its own baseline. If unavailable, the first result seeds the next turn.
      try {
        // The SDK buffers the prompt during initialize, so its query object
        // alone is not proof that Claude can accept the first message.
        const mcpStartup = {
          threadId, signal: controller.signal, timeoutMs: this.options.mcpStartupTimeoutMs ?? CLAUDE_MCP_STARTUP_TIMEOUT_MS,
        };
        if (registerOwnedMcp && config.mcpServers) {
          // Apply the entire catalog once the local child is pinned. Passing
          // the optional servers at initialize would send their config twice.
          await configureClaudeStartupMcp(current.query, {}, { ...mcpStartup, initialize: true });
          const child = ownedChild;
          const registration = child ? await registerOwnedMcp(child, () => !controller.signal.aborted
            && ownedChild === child && !child.killed && child.exitCode === null && child.signalCode === null) : undefined;
          if (registration) {
            try {
              await configureClaudeStartupMcp(current.query, {
                ...config.mcpServers, [PWRAGENT_TOOL_NAMESPACE]: registration.server,
              }, { ...mcpStartup, initialize: false, verifyOwnedConnection: true });
              current.ownedMcp = registration;
              current.onClosed.push(registration.revoke);
            } catch {
              registration.revoke();
              controller.signal.throwIfAborted();
            }
          }
          if (!current.ownedMcp) {
            await configureClaudeStartupMcp(current.query, config.mcpServers, { ...mcpStartup, initialize: false });
          }
        } else if (config.mcpServers && Object.keys(config.mcpServers).length > 0) {
          await configureClaudeStartupMcp(current.query, config.mcpServers, { ...mcpStartup, initialize: initializeMcp });
        }
        if (config.jobMonitorCreationEnabled !== undefined) {
          // A startup status without a tool list gives no evidence of drift.
          // Keep the launch setting so an unchanged preference can reuse the session.
          const listed = await claudeTelemetry(() => readClaudeJobMonitorCatalog(current.query!));
          current.config.jobMonitorCreationEnabled = listed ?? config.jobMonitorCreationEnabled;
        }
        // A fork's totals start from its source's, so it reads them too.
        if ((session.sdkSessionId ?? session.forkFromSdkSessionId) && !session.modelUsage) {
          const usage = await claudeTelemetry(() => current.query!.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
          if (usage?.session?.model_usage) session.modelUsage = usage.session.model_usage;
        }
        controller.signal.throwIfAborted();
        promptAccepted = true;
      } finally { releasePrompt(); }
      turn.usageBaseline = session.modelUsage;
      turn.needsUsageBaseline = Boolean(session.sdkSessionId ?? session.forkFromSdkSessionId) && !session.modelUsage;
      const done = current.done = this.consume(current);
      // consume owns every error after launch, including terminal notification.
      this.sessionRuns.add(done);
      void done.catch((error) => {
        claudeBackendLog.warn("Claude session ended with an error", {
          threadId, turnId: turn.turnId, error: error instanceof Error ? error.message : String(error),
        });
      }).finally(() => this.sessionRuns.delete(done));
      return { backend: "claude", threadId, turnId: turn.turnId };
    } catch (error) {
      const cancelled = controller.signal.aborted;
      // With MCP initialization the SDK can reject before consume sees a result.
      const detail = claudeExceptionMessage(error, live?.stderr ?? "", live?.redactSecrets);
      const gone = !cancelled && error instanceof Error
        ? claudeResumedSessionGone([error.message.replace(/^Claude Code returned an error result: /, "")], live?.resumed)
        : undefined;
      const failure = cancelled ? "Claude turn cancelled before sending the prompt." : gone ?? detail;
      if (!cancelled) claudeBackendLog.warn("Claude turn failed during startup", {
        threadId, turnId: turn.turnId, error: failure, stderr: live?.stderr.slice(-320),
      });
      turn.ending = true;
      if (live) {
        live.closing = true;
        try { await this.closeSession(live); }
        catch { /* The startup failure still owns the terminal result. */ }
        // A steer accepted during startup writes its own row; let it land
        // before the failed status, so the failed status is final.
        await this.settleInputWrites(live);
        if (this.sessions.get(threadId) === live) this.sessions.delete(threadId);
        this.runSessionClosed(live);
      }
      if (turn.started) await this.finishUnsentTurn(threadId, turn, failure, live?.usesProviderAuth, cancelled);
      if (gone === CLAUDE_SESSION_GONE_MESSAGE && live?.resumed && shouldAutoArchiveGoneClaudeSession({
        source: "resume", sdkSessionId: live.resumed.sdkSessionId, fork: live.resumed.fork,
        ephemeral: live.session.ephemeral, alreadyArchived: live.session.thread.archivedAt !== undefined,
        cancelled: turn.interrupted === true,
      })) {
        throw new ClaudeStartupSessionGoneError(live.resumed.sdkSessionId, error);
      }
      throw new Error(failure, { cause: error });
    } finally {
      if (this.starting.get(threadId) === controller) this.starting.delete(threadId);
    }
  }

  /**
   * Send the turn's message into the thread's live session, so its tasks keep
   * running. Returns undefined when the session must be relaunched first.
   */
  private async continueSession(
    live: LiveSession,
    params: ClaudeTurnParams,
    carriedReleases: (() => void)[],
  ): Promise<ClaudeTurnStart | undefined> {
    const { threadId } = params;
    const session = await this.store.read(threadId);
    if (session.thread.archivedAt) throw new Error("Restore this Claude thread before sending a message.");
    const content = await claudeInput(this.claudePrompt(session.cwd, params.input));
    // A message that cannot be sent must not change the session's settings.
    if (live.turn) throw new ClaudeTurnActiveError("A Claude turn is already active for this thread.");
    this.assertFactorySession(params, live);
    if (!live.closing && !await this.reconfigure(live, this.resolveTurnConfig(params, session))) {
      if (params.factoryAccountId !== undefined) throw new Error("Factory cannot relaunch the verified Claude session.");
      // A native follow-up turn may have opened while reconfigure() awaited the CLI.
      // Never close the session out from under an active turn.
      if (live.turn) throw new ClaudeTurnActiveError("A Claude turn is already active for this thread.");
      if (live.closing || this.sessions.get(threadId) !== live) return undefined;
      // Only a new process takes this setting, and this one runs no task.
      claudeBackendLog.info("Relaunching Claude to apply the turn's settings", { threadId });
      // This turn registered the thread's MCP grants again; the new session uses them.
      carriedReleases.push(...live.onClosed.splice(0));
      await this.closeSession(live);
      return undefined;
    }
    if (live.turn) throw new ClaudeTurnActiveError("A Claude turn is already active for this thread.");
    if (live.closing || this.sessions.get(threadId) !== live) return undefined;
    this.assertFactorySession(params, live, true);
    const turn = claudeTurn(threadId, ++this.authSequence, live.session);
    if (params.isCompactCommand === true || isClaudeCompactTurnInput(params.input)) {
      turn.isCompactCommand = true;
    }
    live.turn = turn;
    live.lastTurnId = turn.turnId;
    live.selfStartedBy = undefined;
    // Claude runs prompts in order, so a dropped prompt's result comes before
    // this turn's own and lands in it. None is left to open no turn after it.
    live.heldSelfStarts = 0;
    if (live.followUpTimer) this.clearTimer(live.followUpTimer);
    live.followUpTimer = undefined;
    // A steer for this turn must follow its prompt into the input stream.
    const prompted = claudeDeferred();
    live.inputWrites = live.inputWrites.then(() => prompted.promise);
    try {
      await this.beginTurn(live, turn, session, params.input, params.messageOrigin);
      // The session closed while the turn opened; its prompt was never sent.
      if (live.closing) throw new Error("Claude stopped before the message was sent.");
      this.assertFactorySession(params, live, true);
      // The turn id doubles as the prompt's UUID, which a rewind targets.
      const uuid = claudePromptUuid(turn);
      turn.pendingSteers.add(uuid);
      params.factorySubmitting?.();
      live.input.push({ type: "user", uuid, priority: "next", parent_tool_use_id: null, message: { role: "user", content } });
    } catch (error) {
      turn.ending = true;
      if (live.turn === turn) live.turn = undefined;
      const failure = claudeExceptionMessage(error, "", live.redactSecrets);
      claudeBackendLog.warn("Claude turn failed to start in a live session", { threadId, turnId: turn.turnId, error: failure });
      // A session that closed meanwhile has already ended a started turn.
      if (turn.started && !turn.ended.settled) await this.finishUnsentTurn(threadId, turn, failure, live.usesProviderAuth);
      throw error;
    } finally {
      prompted.resolve();
    }
    return { backend: "claude", threadId, turnId: turn.turnId };
  }

  /**
   * Apply a turn's settings to a live session; false when it must relaunch.
   * A relaunch stops the session's tasks and ends the wakes Claude scheduled,
   * so with either pending a setting only a new process takes waits for one,
   * and a rejected change fails the turn instead.
   */
  private async reconfigure(live: LiveSession, config: ClaudeSessionConfig): Promise<boolean> {
    const query = live.query;
    if (!query) return false;
    const keepTasks = this.processHoldsWork(live);
    if (config.routedApiKeyId !== live.config.routedApiKeyId || config.routedKeyRevision !== live.config.routedKeyRevision) {
      if (keepTasks) throw new Error("Finish Claude background work before changing turn keys.");
      return false;
    }
    // Settings environment rows are fixed when the process starts. Background
    // work keeps the old environment until the session relaunches.
    if (config.providerEnvRevision !== live.config.providerEnvRevision) {
      if (!keepTasks) return false;
      claudeBackendLog.info("Deferring a new Claude environment until the session relaunches", {
        threadId: live.session.thread.id, taskCount: live.tasks.active().length,
      });
      config.providerEnvRevision = live.config.providerEnvRevision;
    }
    // The system prompt and the process environment are fixed when the
    // process starts.
    if (config.instructions !== live.config.instructions) {
      if (!keepTasks) return false;
      claudeBackendLog.info("Deferring new Claude instructions until the session relaunches", {
        threadId: live.session.thread.id, taskCount: live.tasks.active().length,
      });
    }
    if (config.additionalDirectories.join("\n") !== live.config.additionalDirectories.join("\n")) {
      if (!keepTasks) return false;
      claudeBackendLog.info("Deferring new Claude directories until the session relaunches", {
        threadId: live.session.thread.id, taskCount: live.tasks.active().length,
      });
    }
    if (config.shellEnvironmentKey !== live.config.shellEnvironmentKey) {
      if (!keepTasks) return false;
      claudeBackendLog.info("Deferring a new Claude environment until the session relaunches", {
        threadId: live.session.thread.id, taskCount: live.tasks.active().length,
      });
    }
    if (config.contextWindow !== live.config.contextWindow) {
      if (!keepTasks) return false;
      claudeBackendLog.info("Deferring a new Claude context window until the session relaunches", {
        threadId: live.session.thread.id, taskCount: live.tasks.active().length,
      });
    }
    // Without the rules Claude asks before PwrAgent's gateway or forge policy
    // does, which is safe, so running tasks keep the process until it relaunches.
    if (config.allowedTools.join("\n") !== live.config.allowedTools.join("\n")) {
      if (!keepTasks) return false;
      claudeBackendLog.info("Deferring new Claude tool permissions until the session relaunches", {
        threadId: live.session.thread.id, taskCount: live.tasks.active().length,
      });
    }
    if (config.strictMcpConfig !== live.config.strictMcpConfig) return false;
    if (config.skillPlugin !== live.config.skillPlugin) {
      if (!keepTasks) return false;
      claudeBackendLog.info("Deferring PwrAgent skills until the session relaunches", {
        threadId: live.session.thread.id, taskCount: live.tasks.active().length,
      });
    }
    // The server's URL stays the same, so setMcpServers would keep Claude's
    // listing. PwrAgent refuses an unlisted call meanwhile.
    if (config.agentToolCatalogKey !== live.config.agentToolCatalogKey) {
      if (!keepTasks) return false;
      claudeBackendLog.info("Deferring a new agent tool catalog until the session relaunches", {
        threadId: live.session.thread.id, taskCount: live.tasks.active().length,
      });
    }
    try {
      if (config.model !== live.config.model && config.wireModel !== live.config.wireModel) {
        await query.setModel(config.wireModel);
        live.config.wireModel = config.wireModel;
      }
      live.config.model = config.model;
      if (config.effort !== live.config.effort) {
        // null returns the session to the model's default effort.
        await query.applyFlagSettings({ effortLevel: config.effort ?? null });
        live.config.effort = config.effort;
      }
      if (config.permissionMode !== live.config.permissionMode) {
        await query.setPermissionMode(config.permissionMode);
        live.config.permissionMode = config.permissionMode;
      }
      if (config.mcpKey !== live.config.mcpKey) {
        const servers = config.mcpServers ?? {};
        const effectiveServers = live.ownedMcp && servers[PWRAGENT_TOOL_NAMESPACE]
          ? { ...servers, [PWRAGENT_TOOL_NAMESPACE]: live.ownedMcp.server }
          : servers;
        // Claude can apply part of an update before reporting a failure.
        live.config.mcpKey = undefined;
        const result = await query.setMcpServers(effectiveServers);
        checkClaudeMcpServerResults(effectiveServers, result.errors, live.session.thread.id);
        live.config.mcpServers = config.mcpServers;
        live.config.mcpKey = config.mcpKey;
      }
      await this.refreshJobMonitorCatalog(live, config.jobMonitorCreationEnabled);
      return true;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      claudeBackendLog.warn("Could not apply turn settings to the live Claude session", {
        threadId: live.session.thread.id, keepTasks, error: detail,
      });
      if (!keepTasks) return false;
      throw new Error(`Claude could not apply this message's settings while its background tasks run: ${detail}`, { cause: error });
    }
  }

  private async refreshJobMonitorCatalog(live: LiveSession, enabled: ClaudeSessionConfig["jobMonitorCreationEnabled"]): Promise<void> {
    const query = live.query;
    if (!query || typeof enabled !== "boolean") return;
    while (live.jobMonitorCatalogRefresh) await live.jobMonitorCatalogRefresh.catch(() => undefined);
    if (live.closing || enabled === live.config.jobMonitorCreationEnabled) return;
    // Reconnecting the same server refreshes its tool list. Keep dispatch
    // closed until Claude confirms the new list.
    live.config.jobMonitorCreationEnabled = "unverified";
    const refresh = (async () => {
      const listed = await claudeTelemetry(async () => {
        await query.reconnectMcpServer(PWRAGENT_TOOL_NAMESPACE);
        return await readClaudeJobMonitorCatalog(query);
      });
      if (listed !== enabled) throw new Error("Claude could not confirm the Job Monitors tool catalog. Try sending again.");
      live.config.jobMonitorCreationEnabled = enabled;
    })();
    live.jobMonitorCatalogRefresh = refresh;
    try { await refresh; }
    finally { live.jobMonitorCatalogRefresh = undefined; }
  }

  /** Show the operator's message and open the desktop turn. */
  private async beginTurn(
    live: LiveSession,
    turn: RunningTurn,
    session: ClaudeSession,
    input: AppServerTurnInputItem[],
    origin?: AppServerThreadMessageOrigin,
  ): Promise<void> {
    const threadId = session.thread.id;
    const parts = claudeUserMessageParts(input);
    const user: AppServerThreadMessageEntry = {
      type: "message", id: `user:${turn.turnId}`, role: "user",
      text: parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"),
      parts,
      createdAt: Date.now(), turn: { id: turn.turnId, status: "in_progress", startedAt: turn.startedAt },
    };
    const firstPrompt = input.find((item) => item.type === "text" && item.text.trim());
    turn.titlePrompt = firstPrompt?.type === "text" ? firstPrompt.text : undefined;
    if (session.thread.titleSource === "fallback" && firstPrompt?.type === "text") {
      const title = firstPrompt.text.replace(/\s+/g, " ").trim().slice(0, 80);
      const changed = await this.store.withMetadataMutation(threadId, async () => {
        const current = await this.store.read(threadId);
        if (current.thread.titleSource !== "fallback") return false;
        current.thread.title = title;
        current.thread.titleSource = "derived";
        await this.store.save(current);
        return true;
      });
      if (changed) {
        Object.assign(session.thread, { title, titleSource: "derived" });
        if (live.session !== session) Object.assign(live.session.thread, { title, titleSource: "derived" });
        await this.emit({ method: "thread/name/updated", params: { threadId, threadName: title, titleSource: "derived" } });
      }
    }
    turn.entries.set(user.id, user);
    await this.appendTurnEntries(threadId, turn, [user]);
    turn.started = true;
    await this.emit({ method: "turn/started", params: {
      threadId, turn: { id: turn.turnId, status: "in_progress", startedAt: turn.startedAt },
    } });
    await this.emit({ method: "item/completed", params: {
      threadId, turnId: turn.turnId,
      item: { id: user.id, type: "userMessage", text: user.text, content: parts, ...(origin ? { origin: transcriptMessageOrigin(origin) } : {}) },
    } });
  }

  /** Persist the terminal state of a turn whose prompt was never sent. */
  private async finishUnsentTurn(
    threadId: string, turn: RunningTurn, failure: string, usesProviderAuth: boolean | undefined, cancelled = false,
  ): Promise<void> {
    this.sessions.get(threadId)?.accountChecked.resolve();
    const status = cancelled ? "cancelled" : "failed";
    const end = { turnId: turn.turnId, status, startedAt: turn.startedAt } as const;
    for (const entry of turn.entries.values()) {
      entry.turn = { id: turn.turnId, status, startedAt: turn.startedAt };
    }
    try {
      const loginRejected = !cancelled && await this.observeTurnAuth(turn, usesProviderAuth, failure);
      this.rememberTurnEnd({ id: turn.turnId, status, startedAt: turn.startedAt });
      try { await this.store.append(threadId, this.unsavedTurnEntries(turn), end); }
      catch (error) { this.holdUnsavedTurn(threadId, turn, end, failure, error); }
      if (cancelled) {
        await this.emit({ method: "turn/cancelled", params: {
          threadId, turnId: turn.turnId, turn: { id: turn.turnId, status: "cancelled", startedAt: turn.startedAt },
        } });
        return;
      }
      const recovery = loginRejected ? "claudeSignIn"
        : failure === CLAUDE_SESSION_GONE_MESSAGE || failure === CLAUDE_FORK_SOURCE_GONE_MESSAGE
          ? "claudeSessionGone" : undefined;
      await this.emit({ method: "turn/failed", params: {
        threadId, turnId: turn.turnId,
        turn: { id: turn.turnId, status: "failed", startedAt: turn.startedAt, error: {
          message: failure, ...(recovery ? { recovery } : {}),
        } },
      } });
    } finally {
      turn.ended.resolve();
    }
  }

  private rememberTurnEnd(turn: AppServerThreadTurnMetadata): void {
    this.recentTurnEnds.set(turn.id, turn);
    if (this.recentTurnEnds.size > 256) this.recentTurnEnds.delete(this.recentTurnEnds.keys().next().value!);
  }

  /** Keep a turn's end that could not be saved, with a row that says why it failed. */
  private holdUnsavedTurn(
    threadId: string, turn: RunningTurn,
    end: Parameters<ClaudeSessionStore["holdUnsaved"]>[2] & {}, failure: string, error: unknown,
  ): void {
    claudeBackendLog.warn("Could not save the end of a Claude turn", {
      threadId, turnId: turn.turnId, error: error instanceof Error ? error.message : String(error),
    });
    const entries = this.unsavedTurnEntries(turn);
    if (end.status === "failed") {
      const { turnId: id, status, startedAt } = end;
      entries.push(turnFailureEntry(threadTurnError(id, { message: failure }, end.completedAt ?? Date.now()), { id, status, startedAt }));
    }
    this.store.holdUnsaved(threadId, entries, end);
  }

  /** Save a row whose turn has ended. No turn is left to fail, or to save it again. */
  private async appendAfterTurn(threadId: string, entry: AppServerThreadEntry): Promise<void> {
    try { await this.store.append(threadId, [entry]); }
    catch (error) {
      claudeBackendLog.warn("Could not save a Claude row after its turn", {
        threadId, itemId: entry.id, error: error instanceof Error ? error.message : String(error),
      });
      this.store.holdUnsaved(threadId, [entry]);
    }
  }

  /** Save entries of the open turn, and remember what was saved. */
  private async appendTurnEntries(threadId: string, turn: RunningTurn, entries: AppServerThreadEntry[]): Promise<void> {
    let batch = entries;
    if (entries.length > 0 && turn.unsavedStreamedIds.size > 0) {
      // Flush any earlier unsaved streamed text or non-empty reasoning entries
      // ahead of later entries (e.g. steer user messages or notices) so disk
      // history matches live first-observed order in every interleaving.
      const incomingIds = new Set(entries.map((entry) => entry.id));
      const maxOrder = Math.max(...entries.map((entry) => turn.entryOrder.get(entry.id) ?? Infinity));
      const preceding: AppServerThreadEntry[] = [];
      for (const id of [...turn.unsavedStreamedIds]) {
        if (incomingIds.has(id)) continue;
        const entry = turn.entries.get(id);
        if (!entry) {
          turn.unsavedStreamedIds.delete(id);
          continue;
        }
        if ((turn.entryOrder.get(id) ?? Infinity) < maxOrder) {
          // Leave empty/whitespace-only thinking blocks unpersisted so omitted
          // reasoning never creates a ghost row on disk.
          if (entry.type === "reasoning" && !hasInlineReasoningBodyText(entry)) continue;
          preceding.push(entry);
        }
      }
      if (preceding.length > 0) {
        batch = [...preceding, ...entries].sort(
          (left, right) => (turn.entryOrder.get(left.id) ?? Infinity) - (turn.entryOrder.get(right.id) ?? Infinity),
        );
      }
    }
    // Capture versions before the write so changes during it are saved at turn end.
    const versions = batch.map((entry) => [entry.id, claudeSavedEntryVersion(entry)] as const);
    await this.store.append(threadId, batch);
    for (const [id, version] of versions) {
      turn.savedEntries.set(id, version);
      turn.unsavedStreamedIds.delete(id);
    }
  }

  /** Persist completed reasoning entries and forward their live notifications. */
  private async applyReasoningMutation(
    threadId: string, turn: RunningTurn, mutation: ClaudeReasoningMutation,
  ): Promise<void> {
    if (mutation.persisted.length > 0) await this.appendTurnEntries(threadId, turn, mutation.persisted);
    for (const notification of mutation.notifications) await this.emit(notification);
  }

  /**
   * The turn's entries whose latest content was never saved: a message still
   * streaming when the turn ended, or an entry changed after its last save.
   */
  private unsavedTurnEntries(turn: RunningTurn): AppServerThreadEntry[] {
    return [...turn.entries.values()].filter((entry) => turn.savedEntries.get(entry.id) !== claudeSavedEntryVersion(entry));
  }

  private async emit(notification: AgentEvent["notification"]): Promise<void> {
    await this.options.emit({ backend: "claude", notification });
  }

  private async publishModels(models: BackendModelOption[]): Promise<void> {
    if (models.length === 0) return;
    const projected = applyClaudeDefaultContextWindow(models, this.options.readContextWindow?.() ?? "1m");
    const changed = JSON.stringify(this.models) !== JSON.stringify(projected);
    this.models = projected;
    if (changed) await this.emit({ method: "backend/providerStatus/updated", params: { backend: "claude" } });
  }

  private refreshModelCatalog(): Promise<void> {
    if (this.closing) return Promise.resolve();
    const epoch = this.launchEpoch;
    const inFlight = this.modelDiscovery;
    if (inFlight?.epoch === epoch) return inFlight.promise;
    if (!this.installation.executable) return Promise.resolve();
    const discovery = {
      epoch,
      promise: (async () => {
        // One Claude Code discovery at a time; an older one finishes first.
        await inFlight?.promise.catch(() => {});
        if (this.closing || epoch !== this.launchEpoch) return;
        // Always discover with 1M enabled so `[1m]` variants are visible even
        // when the operator's Default context window is Standard (200k).
        const defaultContextWindow = this.options.readContextWindow?.() ?? "1m";
        const env = await this.launchEnvironment({ contextWindow: "1m" });
        const { executable, version } = this.installation;
        if (this.closing || epoch !== this.launchEpoch || !executable) return;
        const models = await this.ownDiscoveryOperation(
          (this.options.discoverModels ?? discoverClaudeModels)({
            executable, env, signal: this.discoveryController.signal, ...(version ? { cliVersion: version } : {}),
            defaultContextWindow,
            onRawCatalog: (rawCatalog) => {
              if (this.closing || this.launchEpoch !== epoch) return;
              this.sdkCatalogResolutions = new Map(
                rawCatalog.map((entry) => [entry.value.toLowerCase(), entry.resolvedModel] as const),
              );
            },
            ...(this.installation.authMethod === "gateway" && this.verifiedModelEpoch !== epoch ? {
              onInitialGatewayModels: (initial: BackendModelOption[]) => {
                if (this.closing || this.launchEpoch !== epoch) return;
                // A status listener may close the backend, which drains this query.
                void this.publishModels(initial).catch((error: unknown) => {
                  claudeBackendLog.warn("Could not publish initial Claude gateway models", { error: String(error) });
                });
              },
            } : {}),
            context: {
              authMethod: this.installation.authMethod ?? "unknown",
              ...(this.installation.authMethod === "gateway" && this.installation.gatewayUrl
                ? { gatewayUrl: this.installation.gatewayUrl }
                : {}),
            },
          }),
        );
        if (this.closing) return;
        if (epoch !== this.launchEpoch) {
          // Claude Code answered for a sign-in or window that has changed since.
          claudeBackendLog.info("Dropped a Claude model catalog read before the sign-in or context window changed");
          return;
        }
        if (models.length) this.verifiedModelEpoch = epoch;
        this.nextModelRefreshAt = Date.now() + 60_000;
        await this.publishModels(models);
      })().finally(() => { if (this.modelDiscovery === discovery) this.modelDiscovery = undefined; }),
    };
    this.modelDiscovery = discovery;
    return discovery.promise;
  }

  private async refreshGlobalModels(): Promise<void> {
    if (this.closing) return;
    // Gateway discovery can validate missing models with one-token requests.
    // Startup, sign-in and Check again refresh it; ordinary turns reuse it.
    if (this.installation.authMethod === "gateway" && this.verifiedModelEpoch === this.launchEpoch) return;
    if (this.modelDiscovery?.epoch === this.launchEpoch || Date.now() < this.nextModelRefreshAt) return;
    // A new turn can recover missing/stale metadata, but never spawns more
    // than one global probe per minute or waits for it to consume the stream.
    this.nextModelRefreshAt = Date.now() + 60_000;
    await this.refreshModelCatalog();
  }

  private ownDiscoveryOperation<T>(operation: Promise<T>): Promise<T> {
    this.discoveryOperations.add(operation);
    void operation.finally(() => this.discoveryOperations.delete(operation)).catch(() => {});
    return operation;
  }

  private async consume(live: LiveSession): Promise<void> {
    const session = live.session;
    const threadId = session.thread.id;
    let failure: string | undefined;
    const iterator = live.query![Symbol.asyncIterator]();
    let drain = false;
    let pendingExitRead: Promise<IteratorResult<SDKMessage, void>> | undefined;
    try {
      for (;;) {
        const pending = iterator.next();
        // A wake can close the session while this read waits. Closing the
        // query then rejects it, which nothing else observes.
        pending.catch(() => {});
        let step: IteratorResult<SDKMessage, void> | typeof CLAUDE_WAKE;
        while ((step = await Promise.race([pending, live.wake.promise])) === CLAUDE_WAKE) {
          live.wake = claudeWakeSignal();
          // Claude did not answer a Stop in time. End the turn here; the
          // session stays up for its tasks.
          if (live.turn?.abandoned) await this.endTurn(live, live.turn);
          if (!live.turn && this.sessionSettled(live)) break;
        }
        if (step === CLAUDE_WAKE) {
          drain = true;
          pendingExitRead = pending;
          break;
        }
        if (step.done) break;
        const message = step.value;
        live.messageSeq += 1;
        if (message.type === "system" && message.subtype === "elicitation_complete") {
          if (typeof message.mcp_server_name === "string" && message.mcp_server_name
            && typeof message.elicitation_id === "string" && message.elicitation_id) {
            await this.emit({ method: "mcpServer/elicitation/complete", params: {
              threadId, serverName: message.mcp_server_name, elicitationId: message.elicitation_id,
            } });
          }
          continue;
        }
        const topLevel = (message.type === "assistant" || message.type === "stream_event") && !message.parent_tool_use_id;
        // Claude answers a settled task with a native turn of its own. With no
        // desktop turn open, that native turn gets one. A prompt a lock held
        // never reaches the model; its init and banner open no turn.
        if (!live.turn && (topLevel || (live.heldSelfStarts === 0 && message.type === "system"
          && (message.subtype === "init" || message.subtype === "local_command_output")))) {
          await this.startFollowUpTurn(live);
        }
        const turn = live.turn;
        if (turn && message.type === "assistant" && !message.parent_tool_use_id && message.error) {
          const detail = message.message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
          turn.resultFailure = detail.trim() || `Claude reported an API error (${message.error}).`;
        }
        if (message.type === "conversation_reset") {
          // The reset names a UI conversation. The old envelope ID and the
          // new conversation ID can both differ from the next SDK session ID.
          live.resumed = undefined;
          await this.closeOrphanedTaskRows(live, true, live.detachedToolUseIds);
          for (const id of live.detachedToolUseIds) live.toolRows.delete(id);
          live.detachedToolUseIds.clear();
          await live.contextRefresh?.promise;
          live.contextWindow = undefined;
          if (turn) {
            turn.usageBaseline = undefined;
            turn.needsUsageBaseline = false;
          }
          const reset = (metadata: ClaudeSession) => {
            // Sub-agent transcripts stay with their parent SDK sessions.
            // These IDs are read-only history, including a reset before init.
            metadata.resetSessionIds = [...new Set([
              metadata.sdkSessionId, message.session_id, metadata.forkFromSdkSessionId, ...metadata.resetSessionIds ?? [],
            ].filter((id): id is string => Boolean(id)))];
            metadata.awaitingResetInit = true;
            delete metadata.sdkSessionId;
            delete metadata.forkFromSdkSessionId;
            delete metadata.resumeSessionAt;
            delete metadata.sdkSessionDir;
            delete metadata.primerPending;
            delete metadata.contextWindow;
            delete metadata.modelUsage;
          };
          reset(session);
          await this.store.withMetadataMutation(threadId, async () => {
            const metadata = await this.store.read(threadId);
            reset(metadata);
            await this.store.save(metadata);
          });
        }
        if (message.type === "system" && message.subtype === "init") {
          live.lastActivitySeq = live.messageSeq;
          // Never publish this query's project-scoped supportedModels() to
          // the backend-wide picker. Recover through separate global discovery.
          void this.refreshGlobalModels().catch(() => {});
          // Each native turn starts with init, including Claude's follow-up to
          // a settled task. Only the first needs the session's metadata.
          const firstInit = !live.initialized;
          live.initialized = true;
          if (firstInit || session.sdkSessionId !== message.session_id) {
            // A new session's file is written under this query's cwd.
            const newSession = session.sdkSessionId !== message.session_id;
            session.sdkSessionId = message.session_id;
            delete session.awaitingResetInit;
            // The query resumed at a rewind's point; later resumes follow
            // the branch it now writes.
            session.resumeSessionAt = undefined;
            session.forkFromSdkSessionId = undefined;
            if (newSession) session.sdkSessionDir = undefined;
            const current = await this.store.withMetadataMutation(threadId, async () => {
              const metadata = await this.store.read(threadId);
              metadata.sdkSessionId = message.session_id;
              delete metadata.awaitingResetInit;
              delete metadata.resumeSessionAt;
              delete metadata.forkFromSdkSessionId;
              // The new session now holds the primer; later turns resume it.
              delete metadata.primerPending;
              session.primerPending = undefined;
              if (newSession) delete metadata.sdkSessionDir;
              await this.store.save(metadata);
              return metadata;
            });
            // A new turn ends every rewind's undo; drop the files kept for one.
            if (current.rewinds?.some((rewind) => rewind.fileBackup)) {
              void rm(this.store.rewindBackupDirectory(threadId), { recursive: true, force: true }).catch(() => {});
            }
          }
          // The native control request returns Claude's stored/in-flight title
          // while inference continues. Waiting for result leaves long first
          // turns named after the raw prompt for their entire duration.
          if (turn) turn.titleUpdate ??= this.updateTitle(live, turn);
          if (message.terminal_slash_commands) this.terminalCommands = new Set(message.terminal_slash_commands);
          live.capabilities = message.capabilities ?? [];
          if (firstInit) await Promise.all([
            // A probe that finds no windows keeps the last reading, so the
            // account must be confirmed first.
            this.checkAccount(live).finally(() => live.accountChecked.resolve()).then(() => this.refreshUsage(live)),
            // The context listing says which commands are skills, so it is
            // read before the command list is published.
            this.refreshContext(live)
              .then(() => claudeTelemetry(() => live.query!.supportedCommands()))
              .then((commands) => commands && this.publishCommands(session, commands)),
          ]);
        }
        if (message.type === "system" && message.subtype === "commands_changed") {
          // A skill found in a subfolder joins the context listing too.
          await this.refreshContext(live);
          await this.publishCommands(session, message.commands);
        }
        if (message.type === "system" && message.subtype === "session_state_changed") {
          live.sessionState = message.state;
          if (message.state !== "idle") live.lastActivitySeq = live.messageSeq;
        }
        if (topLevel) live.lastActivitySeq = live.messageSeq;
        if (turn && message.type === "stream_event" && !message.parent_tool_use_id) {
          const event = message.event;
          if (event.type === "message_start") {
            turn.streamMessageId = event.message.id;
            await this.applyReasoningMutation(threadId, turn, turn.reasoning.onMessageStart(turn.streamMessageId));
          } else if (event.type === "content_block_start" && turn.streamMessageId) {
            await this.applyReasoningMutation(threadId, turn, turn.reasoning.onContentBlockStart(turn.streamMessageId, event.index, event.content_block));
          } else if (event.type === "content_block_delta" && event.delta.type === "text_delta" && turn.streamMessageId) {
            const messageId = turn.streamMessageId;
            const previous = turn.entries.get(messageId);
            const createdAt = previous?.createdAt ?? Date.now();
            const entry: AppServerThreadMessageEntry = {
              type: "message", id: messageId, role: "assistant",
              text: (previous?.type === "message" ? previous.text : "") + event.delta.text,
              createdAt,
              turn: { id: turn.turnId, status: "in_progress" },
            };
            turn.entries.set(messageId, entry);
            if (!turn.entryOrder.has(messageId)) {
              turn.entryOrderSeq += 1;
              turn.entryOrder.set(messageId, turn.entryOrderSeq);
            }
            if (!turn.savedEntries.has(messageId)) turn.unsavedStreamedIds.add(messageId);
            await this.emit({ method: "item/agentMessage/delta", params: {
              threadId, turnId: turn.turnId, itemId: messageId, delta: event.delta.text, startedAtMs: createdAt,
            } });
          } else if (event.type === "content_block_delta" && event.delta.type === "thinking_delta" && turn.streamMessageId) {
            await this.applyReasoningMutation(threadId, turn, turn.reasoning.onThinkingDelta(turn.streamMessageId, event.index, event.delta.thinking));
          } else if (event.type === "content_block_stop") {
            await this.applyReasoningMutation(threadId, turn, turn.reasoning.onContentBlockStop(event.index));
          } else if (event.type === "message_stop") {
            await this.applyReasoningMutation(threadId, turn, turn.reasoning.onMessageStop());
          }
        }
        if (message.type === "rate_limit_event") {
          const streamLimits = claudeStreamRateLimits(message.rate_limit_info);
          if (turn) {
            const info = message.rate_limit_info as { status?: unknown; resetsAt?: unknown } | undefined;
            if (info?.status === "rejected" && typeof info.resetsAt === "number" && Number.isFinite(info.resetsAt)) {
              turn.rateLimitResetAt = Math.max(turn.rateLimitResetAt ?? 0, info.resetsAt * 1000);
            }
          }
          if (this.mergeRateLimits(streamLimits, false)) {
            await this.emit({ method: "backend/providerStatus/updated", params: { backend: "claude" } });
          }
        }
        const taskMessage = message.type === "system" && CLAUDE_TASK_SUBTYPES.has(message.subtype);
        if (taskMessage) await this.consumeTaskMessage(message, live);
        // A result means the init's account check ran or never will; a
        // turn's account must not wait past its own end.
        if (message.type === "result") live.accountChecked.resolve();
        if (turn) await this.consumeCompleteMessage(message, live, turn);
        if (message.type === "user") await this.consumeToolResults(message, live, turn);
        await this.consumeNotice(message, live, turn, turn?.streamMessageId ?? "");
        // This banner can stop execution without a result on an open input
        // stream. Do not wait for another message to end the desktop turn.
        if (turn && message.type === "system" && message.subtype === "informational" && message.prevent_continuation) {
          if (!this.processHoldsWork(live)) break;
          await this.endTurn(live, turn);
        }
        // The probe is a control round-trip that can wait 1.5s; never hold
        // the stream for it. The result boundary below reads it in order.
        if (turn && message.type === "assistant" && !message.parent_tool_use_id) {
          this.scheduleContextRefresh(live);
        }
        // Subagent requests bill the turn too.
        if (turn && message.type === "assistant") this.scheduleLiveUsage(live, turn);
        if (message.type === "result") {
          live.lastResultSeq = live.messageSeq;
          // The dropped prompt's own result.
          if (!turn && live.heldSelfStarts > 0) live.heldSelfStarts -= 1;
          if (turn) {
            // A message arriving near a result boundary may become another
            // native turn. Keep the turn open until a result acknowledges
            // every accepted input UUID; the first result alone must not
            // discard input.
            await this.settleInputWrites(live);
            for (const id of message.user_message_uuids ?? []) turn.pendingSteers.delete(id);
            if (message.user_message_uuid) turn.pendingSteers.delete(message.user_message_uuid);
            const sessionGone = message.subtype === "error_during_execution"
              ? claudeResumedSessionGone(message.errors, live.resumed) : undefined;
            if (sessionGone && !turn.resultFailure) {
              claudeBackendLog.warn("Claude no longer has the session this thread resumes", {
                threadId, sdkSessionId: live.resumed?.sdkSessionId, fork: live.resumed?.fork,
              });
              if (
                sessionGone === CLAUDE_SESSION_GONE_MESSAGE
                && shouldAutoArchiveGoneClaudeSession({
                  source: "resume",
                  sdkSessionId: live.resumed?.sdkSessionId,
                  fork: live.resumed?.fork,
                  ephemeral: session.ephemeral,
                  alreadyArchived: session.thread.archivedAt !== undefined,
                })
              ) {
                turn.goneOwnSdkSessionId = live.resumed!.sdkSessionId;
              }
            }
            const resultFailure = claudeResultFailure(message);
            turn.resultFailure ??= sessionGone
              ?? (resultFailure && live.redactSecrets ? live.redactSecrets(resultFailure) : resultFailure);
            // The totals are cumulative. A turn stopped after this result must
            // not bill its spend to the next turn.
            if (claudeHasModelUsage(message.modelUsage)) session.modelUsage = message.modelUsage;
            turn.lastResult = message;
            turn.lastResultSeq = live.messageSeq;
            turn.resultSummary = {
              subtype: message.subtype, isError: message.is_error, numTurns: message.num_turns,
              stopReason: message.stop_reason,
              errorCount: message.subtype === "success" ? 0 : message.errors.length,
              resultLength: message.subtype === "success" ? message.result?.length : undefined,
            };
          }
          live.tasks.settleForeground();
        }
        if (taskMessage || message.type === "user" || message.type === "result") await this.publishTasks(live);
        if (live.turn) {
          if (this.turnSettled(live, live.turn)) {
            // Nothing left to keep the process for: end the turn with it.
            if (this.sessionSettled(live, true)) {
              drain = true;
              break;
            }
            await this.endTurn(live, live.turn);
          }
        } else if (this.sessionSettled(live)) {
          drain = true;
          break;
        }
        this.armFollowUpGrace(live);
      }
      live.closing = true;
      const turn = live.turn;
      if (turn?.started && !live.controller.signal.aborted) failure = await this.turnFailure(live, turn);
      if (drain && !live.controller.signal.aborted && !live.released) {
        await this.drainExitNotices(live, iterator, pendingExitRead);
      }
    } catch (error) {
      failure ??= claudeExceptionMessage(error, live.stderr, live.redactSecrets);
    } finally {
      await this.finishSession(live, failure);
    }
  }

  /** The CLI flushes session_writes_lost at exit, after its final result.
   * Close stdin after the last control read, then allow stdout to reach EOF.
   * Bound teardown for an unresponsive CLI. Exit diagnostics cannot revise
   * a result we already accepted.
   */
  private async drainExitNotices(
    live: LiveSession, iterator: AsyncIterator<SDKMessage>, pending?: Promise<IteratorResult<SDKMessage>>,
  ): Promise<void> {
    live.input.close();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => {
      timer = this.scheduleTimer(() => resolve(undefined), this.options.exitNoticeDrainMs ?? 2_000);
    });
    try {
      for (;;) {
        // A grace wake leaves next() in flight. It owns the first exit frame.
        const step = await Promise.race([pending ?? iterator.next(), deadline]);
        pending = undefined;
        if (!step || step.done) return;
        if (step.value.type === "system" && step.value.subtype === "session_writes_lost") {
          await this.consumeNotice(step.value, live, live.turn, "");
        }
      }
    } catch (error) {
      claudeBackendLog.warn("Could not drain Claude exit diagnostics", { threadId: live.session.thread.id, error });
    } finally {
      if (timer) this.clearTimer(timer);
    }
  }

  /**
   * Asked before Claude runs each prompt. A prompt Claude started on its own
   * is kept to send at unlock, and dropped here, while the thread's lock
   * holds it. A held wake has fired, so it leaves the session's wakes.
   */
  private async holdSelfStartedTurn(live: LiveSession, input: UserPromptSubmitHookInput): Promise<boolean> {
    const hold = this.options.holdSelfStartedTurn;
    if (live.closing) return false;
    if (input.source === "system") await this.consumeDetachedNotification(live, input.prompt);
    // An init can open the follow-up turn before this asks. Until Claude
    // writes into it, that turn is still the prompt's own.
    const openFollowUp = live.turn?.followUp === true && live.turn.entries.size === 0;
    const selfStarted = claudeSelfStartedTurn(input, Boolean(live.turn) && !openFollowUp);
    if (!selfStarted) return false;
    const threadId = live.session.thread.id;
    const scheduledBy = this.turnsBehindSelfStart(live, selfStarted, input.source === undefined);
    let held = false;
    try {
      held = await hold?.({ ...selfStarted, threadId, ...(scheduledBy ? { scheduledBy } : {}) }) ?? false;
    } catch (error) {
      claudeBackendLog.warn("Could not hold a turn Claude started while the thread is locked; it runs", {
        threadId, source: selfStarted.source, error: error instanceof Error ? error.message : String(error),
      });
    }
    if (!held) {
      // The model has not run yet, so the turn is attributed before any tool call.
      if (!live.turn) live.selfStartedBy = scheduledBy;
      else if (openFollowUp && scheduledBy) {
        this.options.onFollowUpTurnStarted?.({ threadId, turnId: live.turn.turnId, scheduledBy });
      }
      // Native wakes bypass reconfigure(). This hook runs before Claude sends
      // the prompt, including when init has already opened its desktop turn.
      if (live.config.jobMonitorCreationEnabled !== undefined) {
        try {
          await this.refreshJobMonitorCatalog(live, await this.options.readJobMonitorCreationPreference?.(threadId));
        } catch (error) {
          claudeBackendLog.warn("Could not refresh Job Monitors for a native Claude turn", {
            threadId, source: selfStarted.source, error: claudeExceptionMessage(error, ""),
          });
        }
      }
      return false;
    }
    // An open follow-up turn takes the dropped prompt's result and ends.
    if (!openFollowUp) live.heldSelfStarts += 1;
    // A CLI that names no source may be firing a wake; match that by prompt only.
    const wakeFired = selfStarted.source !== "task_notification"
      ? live.sessionWakes.fired(selfStarted.prompt)
      : input.source === undefined && live.sessionWakes.fired(selfStarted.prompt, { dueFallback: false });
    if (wakeFired) void this.publishSessionWakes(live).catch(() => {});
    claudeBackendLog.info("Held a turn Claude started on its own while the thread is locked", {
      threadId, source: selfStarted.source,
    });
    return true;
  }

  /**
   * The turns that scheduled a prompt Claude submitted on its own, or
   * undefined when nothing names them. The notification's own id comes first;
   * ids further in can be command output, so they only add turns.
   */
  private turnsBehindSelfStart(
    live: LiveSession, { prompt, source }: ClaudeSelfStartedTurn, sourceUnreported: boolean,
  ): string[] | undefined {
    const turns = source === "task_notification"
      ? [...prompt.matchAll(/<(?:task-id|tool-use-id)>([^<>\n]+)<\//g)].map(([, id]) => live.taskTurnIds.get(id!))
      : live.sessionWakes.scheduledBy(prompt, source === "loop_wakeup");
    // A CLI that names no source may be firing a wake.
    const named = !turns.length && sourceUnreported ? live.sessionWakes.scheduledBy(prompt) : turns;
    return named[0] ? [...new Set(named.filter((turnId) => turnId !== undefined))] : undefined;
  }

  /** The CLI can deliver a detached result as a machine-injected task
   * notification instead of another tool_result. Only read the envelope on
   * that delivery path, and only for a call this process saw detach.
   */
  private async consumeDetachedNotification(live: LiveSession, text: string): Promise<void> {
    if (!live.detachedToolUseIds.size) return;
    const header = /^<task-notification>\n<tool-use-id>([^<>\n]+)<\/tool-use-id>\n<task-type>tool_call<\/task-type>\n<status>(completed|failed)<\/status>\n/.exec(text);
    if (!header || !live.detachedToolUseIds.has(header[1])) return;
    const start = text.indexOf("\n<result>\n", header[0].length);
    const end = text.lastIndexOf("\n</result>");
    const status = header[2] === "completed" ? "completed" : "failed";
    const output = start !== -1 && end > start ? text.slice(start + "\n<result>\n".length, end) : `Tool call ${status}.`;
    live.lastNotificationSeq = live.messageSeq;
    await this.settleTaskToolCall(live, header[1], status, output);
  }

  /** Claude answers a settled task on its own; the desktop shows that as a turn. */
  private async startFollowUpTurn(live: LiveSession): Promise<void> {
    const turn = claudeTurn(live.session.thread.id, ++this.authSequence, live.session, true);
    live.turn = turn;
    live.lastTurnId = turn.turnId;
    if (live.followUpTimer) this.clearTimer(live.followUpTimer);
    live.followUpTimer = undefined;
    const scheduledBy = live.selfStartedBy;
    live.selfStartedBy = undefined;
    this.options.onFollowUpTurnStarted?.({
      threadId: live.session.thread.id, turnId: turn.turnId, ...(scheduledBy ? { scheduledBy } : {}),
    });
    await this.emit({ method: "turn/started", params: {
      threadId: live.session.thread.id, turn: { id: turn.turnId, status: "in_progress", startedAt: turn.startedAt },
    } });
  }

  /**
   * A desktop turn can span several native results, one per steer that raced
   * a boundary. It ends at a result that acknowledges every steer, once Claude
   * is idle. A running background task does not hold it open.
   */
  private turnSettled(live: LiveSession, turn: RunningTurn): boolean {
    if (!turn.lastResult) return false;
    // A failed result ends the turn, even before it acknowledges a steer.
    if (turn.resultFailure !== undefined) return true;
    if (turn.pendingSteers.size > 0) return false;
    // The CLI goes idle after its own background-agent loop. A CLI that does
    // not report session state is idle once it reports a result.
    if (live.sessionState !== undefined && live.sessionState !== "idle") return false;
    return live.lastActivitySeq <= turn.lastResultSeq;
  }

  /**
   * The session, and the process with it, ends once no task runs, no wake
   * Claude scheduled is still to come, Claude is idle, and Claude has
   * answered the last task notification. A wake lives in this process.
   */
  private sessionSettled(live: LiveSession, ignoreTurn = false): boolean {
    if (live.turn && !ignoreTurn) return false;
    if (live.released) return true;
    if (this.processHoldsWork(live)) return false;
    if (live.sessionState !== undefined && live.sessionState !== "idle") return false;
    return live.lastNotificationSeq < live.lastResultSeq || live.followUpWaivedAt === live.messageSeq;
  }

  private hasRunningTasks(live: LiveSession): boolean {
    return live.detachedToolUseIds.size > 0 || live.tasks.active().length > 0;
  }

  /** Ending the process would end work: a running task, or a wake Claude scheduled. */
  private processHoldsWork(live: LiveSession): boolean {
    return this.hasRunningTasks(live) || live.sessionWakes.hasPending();
  }

  /** Bound the wait for a follow-up Claude may not run. */
  private armFollowUpGrace(live: LiveSession): void {
    if (live.followUpTimer) this.clearTimer(live.followUpTimer);
    live.followUpTimer = undefined;
    if (live.turn || this.hasRunningTasks(live)) return;
    if (live.lastNotificationSeq < live.lastResultSeq) return;
    if (live.sessionState !== undefined && live.sessionState !== "idle") return;
    const armedAt = live.messageSeq;
    live.followUpTimer = this.scheduleTimer(() => {
      live.followUpTimer = undefined;
      // Any message since arming answers for itself.
      if (live.messageSeq !== armedAt) return;
      live.followUpWaivedAt = armedAt;
      live.wake.wake();
    }, this.options.taskFollowUpGraceMs ?? CLAUDE_TASK_FOLLOW_UP_GRACE_MS);
    live.followUpTimer.unref?.();
  }

  /** Why the turn failed, or undefined; records its usage either way. */
  private async turnFailure(live: LiveSession, turn: RunningTurn): Promise<string | undefined> {
    const result = turn.lastResult;
    // An error result already says why the turn ended; keep its text.
    if (result && (turn.resultFailure !== undefined || turn.pendingSteers.size === 0)) {
      return await this.finishResult(live, turn, result);
    }
    return turn.resultFailure ?? "Claude exited before completing the turn.";
  }

  /** End the desktop turn; the session stays open for the tasks it runs. */
  private async endTurn(live: LiveSession, turn: RunningTurn): Promise<void> {
    turn.ending = true;
    let failure: string | undefined;
    try {
      failure = await this.turnFailure(live, turn);
    } catch (error) {
      failure = claudeExceptionMessage(error, live.stderr, live.redactSecrets);
    }
    await this.settleInputWrites(live);
    await live.contextRefresh?.promise;
    await turn.titleUpdate;
    await this.completeTurn(live, turn, { failure, cancelled: false });
    if (
      failure === CLAUDE_SESSION_GONE_MESSAGE
      && shouldAutoArchiveGoneClaudeSession({
        source: "resume",
        sdkSessionId: turn.goneOwnSdkSessionId,
        ephemeral: live.session.ephemeral,
        alreadyArchived: live.session.thread.archivedAt !== undefined,
        cancelled: turn.interrupted === true,
      })
    ) {
      void this.notifyOwnSessionGone({
        threadId: live.session.thread.id,
        sdkSessionId: turn.goneOwnSdkSessionId!,
        source: "resume",
      });
    }
  }

  /** Close the query, and with it the CLI process and every task it runs. */
  private async finishSession(live: LiveSession, failure: string | undefined): Promise<void> {
    const threadId = live.session.thread.id;
    live.closing = true;
    // The stream can no longer report init. Terminal accounting awaits the
    // account read captured at turn start, so release it before emitting.
    live.accountChecked.resolve();
    if (live.followUpTimer) this.clearTimer(live.followUpTimer);
    if (live.wakeExpiryTimer) clearTimeout(live.wakeExpiryTimer);
    // A turn still opening in a live session is failed by its own start.
    const turn = live.turn?.started ? live.turn : undefined;
    if (turn) turn.ending = true;
    live.input.close();
    await this.settleInputWrites(live);
    await live.contextRefresh?.promise;
    // Join metadata reads and title persistence before closing the query or
    // releasing the workspace, including failed and interrupted turns.
    await turn?.titleUpdate;
    try { live.query?.close(); }
    catch (error) { failure ??= claudeExceptionMessage(error, live.stderr, live.redactSecrets); }
    const cancelled = live.controller.signal.aborted;
    await this.closeOrphanedTaskRows(live, cancelled);
    // Claude's sub-agents end with its process.
    live.tasks.endRunningSubAgents(cancelled ? "stopped" : "failed");
    await this.recordSubAgents(live);
    await this.publishSubAgentActivity(live);
    const release = async () => {
      if (this.sessions.get(threadId) === live) this.sessions.delete(threadId);
      if (live.publishedTaskKey !== "[]") {
        live.publishedTasks = [];
        live.publishedTaskKey = "[]";
        await this.emit({ method: "thread/backgroundTasks/updated", params: { threadId, tasks: [] } });
      }
      // Claude's own wakes end with its process.
      if (live.publishedWakeKey !== "[]") {
        live.publishedWakeKey = "[]";
        await this.emit({ method: "thread/sessionWakes/updated", params: { threadId, wakes: [] } });
      }
    };
    let ownSessionGone: ClaudeOwnSessionGoneEvent | undefined;
    try {
      if (turn) {
        await this.completeTurn(live, turn, { failure, cancelled }, release);
        if (
          failure === CLAUDE_SESSION_GONE_MESSAGE
          && shouldAutoArchiveGoneClaudeSession({
            source: "resume",
            sdkSessionId: turn.goneOwnSdkSessionId,
            ephemeral: live.session.ephemeral,
            alreadyArchived: live.session.thread.archivedAt !== undefined,
            cancelled: cancelled || turn.interrupted === true,
          })
        ) {
          ownSessionGone = {
            threadId,
            sdkSessionId: turn.goneOwnSdkSessionId!,
            source: "resume",
          };
        }
      } else {
        try { await this.saveSessionMetadata(live); }
        catch (error) { claudeBackendLog.warn("Could not save Claude session metadata", { threadId, error }); }
        await release();
        if (failure && !cancelled) claudeBackendLog.warn("Claude session failed between turns", { threadId, error: failure, stderr: live.stderr.slice(-320) });
      }
    } finally {
      claudeBackendLog.info("Claude session closed", { threadId, cancelled });
      this.runSessionClosed(live);
    }
    if (ownSessionGone) await this.notifyOwnSessionGone(ownSessionGone);
  }

  private async notifyOwnSessionGone(event: ClaudeOwnSessionGoneEvent): Promise<void> {
    try {
      await this.options.onOwnSessionGone?.(event);
    } catch (error) {
      claudeBackendLog.warn("Automatic archiving of orphaned Claude thread failed", {
        ...event,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private runSessionClosed(live: LiveSession): void {
    live.closed = true;
    live.accountChecked.resolve();
    const cleanupEnvFile = live.envFileCleanup;
    live.envFileCleanup = undefined;
    if (cleanupEnvFile) {
      try { cleanupEnvFile(); }
      catch (error) { claudeBackendLog.warn("Could not clean up Claude env file", error); }
    }
    for (const release of live.onClosed.splice(0)) {
      try { release(); }
      catch (error) { claudeBackendLog.warn("Could not release a Claude session resource", error); }
    }
  }

  /** A task the query took down with it did not complete. */
  private async closeOrphanedTaskRows(
    live: LiveSession, cancelled: boolean,
    toolIds = new Set([...live.tasks.runningToolUseIds(), ...live.launchedToolUseIds, ...live.detachedToolUseIds]),
  ): Promise<void> {
    const threadId = live.session.thread.id;
    for (const id of toolIds) {
      const row = live.toolRows.get(id);
      if (!row || row.entry.status !== "in_progress") continue;
      row.entry.status = cancelled ? "cancelled" : "failed";
      row.entry.details = row.entry.details.map((detail) => ({ ...detail, status: row.entry.status }));
      const warn = (error: unknown) => claudeBackendLog.warn("Could not close a Claude task row", { threadId, itemId: id, error });
      try {
        // The open turn's own end saves its rows if this cannot.
        if (row.turnId === live.turn?.turnId) await this.appendTurnEntries(threadId, live.turn, [row.entry]);
        else await this.appendAfterTurn(threadId, row.entry);
      } catch (error) { warn(error); }
      try { await this.emit({ method: "item/completed", params: { threadId, turnId: row.turnId, item: claudeActivityItem(row.entry) } }); }
      catch (error) { warn(error); }
    }
  }

  /** Save the turn, then report its end. `release` runs between the two. */
  private async completeTurn(
    live: LiveSession, turn: RunningTurn, outcome: { failure?: string; cancelled: boolean },
    release?: () => Promise<void>,
  ): Promise<void> {
    const threadId = live.session.thread.id;
    const { turnId } = turn;
    await this.stopLiveUsage(turn);
    const cancelled = outcome.cancelled || turn.interrupted === true;
    const loginRejected = !cancelled && await this.observeTurnAuth(turn, live.usesProviderAuth, outcome.failure);
    let { failure } = outcome;
    const status = cancelled ? "cancelled" : failure ? "failed" : "completed";
    const end = { turnId, status, startedAt: turn.startedAt, completedAt: Date.now() } as const;
    // Settle any still-streaming thinking blocks before persisting the turn end
    // so cold replays never retain an in_progress or empty reasoning row.
    const settledReasoning = turn.reasoning.settleActive(end.completedAt);
    // A live read and a task row that outlives the turn use these stamps.
    for (const entry of turn.entries.values()) {
      entry.turn = { id: turnId, status, startedAt: end.startedAt, completedAt: end.completedAt };
    }
    try {
      // One record carries the status; only content never saved is written again.
      await this.store.append(threadId, this.unsavedTurnEntries(turn), end);
      await this.saveSessionMetadata(live);
    } catch (error) {
      failure = claudeSaveFailure(error);
      const saveEnd = { ...end, status: cancelled ? "cancelled" : "failed" } as const;
      for (const entry of turn.entries.values()) entry.turn = { ...entry.turn!, status: saveEnd.status };
      this.holdUnsavedTurn(threadId, turn, saveEnd, failure, error);
    }
    this.rememberTurnEnd({
      id: turnId, status: cancelled ? "cancelled" : failure ? "failed" : "completed",
      startedAt: end.startedAt, completedAt: end.completedAt,
    });
    if (live.turn === turn) live.turn = undefined;
    // A task row outlives its turn only while its task runs.
    const running = live.tasks.runningToolUseIds();
    for (const id of live.toolRows.keys()) {
      if (!running.has(id) && !live.launchedToolUseIds.has(id) && !live.detachedToolUseIds.has(id)) live.toolRows.delete(id);
    }
    try {
      try {
        await release?.();
        for (const notification of settledReasoning.notifications) await this.emit(notification);
      } catch (error) {
        // Viewers learn only from the terminal event below that the turn ended.
        claudeBackendLog.warn("Could not report the end of a Claude turn's work", { threadId, turnId, error });
      }
      const diagnostics = {
        threadId, turnId, status: cancelled ? "cancelled" : failure ? "failed" : "completed",
        receivedResult: Boolean(turn.lastResult), ...turn.resultSummary, pendingSteerCount: turn.pendingSteers.size,
        followUp: turn.followUp === true, runningTaskCount: live.tasks.active().length,
        assistantMessageCount: [...turn.entries.values()].filter((entry) => entry.type === "message" && entry.role === "assistant").length,
      };
      if (failure && !cancelled) claudeBackendLog.warn("Claude turn failed", { ...diagnostics, error: failure, stderr: live.stderr.slice(-320) });
      else claudeBackendLog.info("Claude turn finished", diagnostics);
      if (cancelled) {
        await this.emit({ method: "turn/cancelled", params: { threadId, turnId, turn: {
          id: turnId, status: "cancelled", startedAt: turn.startedAt,
        } } });
      } else if (failure) {
        const recovery = loginRejected && failure === outcome.failure ? "claudeSignIn"
          : failure === CLAUDE_SESSION_GONE_MESSAGE || failure === CLAUDE_FORK_SOURCE_GONE_MESSAGE
            ? "claudeSessionGone" : undefined;
        const resultSubtype = turn.lastResult && turn.lastResult.subtype !== "success"
          ? turn.lastResult.subtype
          : turn.lastResult?.stop_reason === "refusal"
            ? "refusal"
            : turn.lastResult?.stop_reason === "max_tokens"
              ? "max_tokens"
              : undefined;
        await this.emit({ method: "turn/failed", params: { threadId, turnId, turn: {
          id: turnId, status: "failed", startedAt: turn.startedAt, error: {
            message: failure,
            ...(recovery ? { recovery } : {}),
            ...(resultSubtype ? { errorCode: resultSubtype } : {}),
            ...(turn.rateLimitResetAt !== undefined ? { rateLimitResetAt: turn.rateLimitResetAt } : {}),
          },
        } } });
      } else {
        await this.emit({ method: "turn/completed", params: { threadId, turnId, turn: {
          id: turnId, status: "completed", startedAt: turn.startedAt,
          output: [...turn.entries.values()].flatMap((entry) => entry.type === "message" && entry.role === "assistant" ? [{ type: "text" as const, text: entry.text }] : []),
        } } });
      }
    } finally {
      // Stop waits on this, so it settles even when a report fails.
      turn.ended.resolve();
    }
  }

  private async observeTurnAuth(turn: RunningTurn, usesProviderAuth: boolean | undefined, failure?: string): Promise<boolean> {
    if (!usesProviderAuth || turn.authSequence < this.authObservation.sequence) return false;
    const expired = Boolean(failure && isClaudeAuthenticationFailure(failure));
    // A local command can complete without calling Anthropic. Only a model
    // response can supersede a rejection after signing in outside PwrAgent.
    if (!expired && (failure || !turn.lastResult?.usage?.output_tokens)) return false;
    const changed = expired !== this.authObservation.expired;
    this.authObservation = { sequence: turn.authSequence, expired };
    if (expired) this.latestProviderSession = undefined;
    if (changed) await this.reportAuthStatus();
    return expired;
  }

  /** Re-read metadata so a live rename/mode change cannot be overwritten. */
  private async saveSessionMetadata(live: LiveSession): Promise<void> {
    const { session } = live;
    // A monitor that calls complete_monitoring ends its own thread before
    // that turn ends. Nothing is left to save, as for the turn's entries.
    if (this.store.isForgotten(session.thread.id)) return;
    await this.store.withMetadataMutation(session.thread.id, async () => {
      const current = await this.store.read(session.thread.id);
      current.sdkSessionId = session.sdkSessionId;
      current.modelUsage = session.modelUsage;
      current.contextWindow = session.contextWindow;
      current.thread.updatedAt = Date.now();
      await this.store.save(current);
    });
  }

  /** Record the result that ends the desktop turn; returns why it failed. */
  private async finishResult(live: LiveSession, turn: RunningTurn, message: SDKResultMessage): Promise<string | undefined> {
    const { session } = live;
    const threadId = session.thread.id;
    const turnId = turn.turnId;
    turn.ending = true;
    // The result's totals are final; a live report must not land after them.
    await this.stopLiveUsage(turn);
    let failure = turn.resultFailure;
    // A normal send with no visible work must not silently look answered.
    // Local slash commands can legitimately finish without model output, and
    // a follow-up Claude starts itself has no send to answer.
    const hasResponse = turn.hasCompletedToolActivity || [...turn.entries.values()].some((entry) =>
      entry.type === "message"
        ? entry.role === "assistant" && entry.text.trim()
        : entry.type !== "reasoning" && !entry.id.startsWith("notice:"));
    if (!failure && !turn.followUp && message.subtype === "success" && message.result?.trim() === ""
      && !hasResponse && !turn.titlePrompt?.trimStart().startsWith("/")) {
      failure = "Claude completed without a response or any tool activity. Try sending the message again.";
    }
    // Even a failed turn may already have requested its title at init;
    // join it before taking the final usage snapshot as well.
    if (!turn.titleUpdate && !failure && !live.controller.signal.aborted) {
      turn.titleUpdate = this.updateTitle(live, turn);
    }
    const requestedTitle = await turn.titleUpdate ?? false;
    if (!failure && !live.controller.signal.aborted) {
      // A native request can time out before Claude persists its title.
      // Keep the result-boundary adoption, without another model request.
      await this.updateTitle(live, turn, false);
    }
    await live.contextRefresh?.promise;
    const [, usage] = await Promise.all([this.refreshContext(live), this.refreshUsage(live)]);
    // Native title generation shares this session's account and model
    // totals. Its request can land after the result's usage snapshot.
    const modelUsage = requestedTitle ? usage?.session?.model_usage ?? message.modelUsage : message.modelUsage;
    if (claudeHasModelUsage(modelUsage)) {
      // The totals are cumulative across every turn the session carried.
      const tokenUsage = claudeTurnUsage(modelUsage, turn.usageBaseline);
      session.modelUsage = modelUsage;
      // Without an old session's baseline, cumulative spend cannot be
      // attributed to this turn. Save it for the next turn, do not bill
      // the pre-existing transcript as new work.
      if (!turn.needsUsageBaseline) {
        await this.emit({ method: "thread/tokenUsage/updated", params: { threadId, turnId, model: tokenUsage.model, tokenUsage } });
      }
    }
    return failure;
  }

  /** Track Claude's tasks and settle the tool calls that started them. */
  private async consumeTaskMessage(message: SDKMessage, live: LiveSession): Promise<void> {
    if (message.type !== "system") return;
    const before = live.tasks.active();
    const startingTurnId = live.turn?.turnId ?? live.lastTurnId;
    // A later run of the same task belongs to the turn that started that run.
    if (message.subtype === "task_started" && startingTurnId) {
      for (const id of [message.task_id, message.tool_use_id]) if (id) live.taskTurnIds.set(id, startingTurnId);
    }
    const { settled } = live.tasks.apply(message);
    // The tracker follows the newest run. Keep the run identity with its
    // tool row so a late terminal receipt can finish that row on any turn.
    if ((message.subtype === "task_started" || message.subtype === "task_progress")
      && message.run_id && message.tool_use_id) {
      const row = live.toolRows.get(message.tool_use_id);
      if (row && (!row.taskRun || (row.taskRun.taskId === message.task_id && row.taskRun.runId < message.run_id))) {
        row.taskRun = { taskId: message.task_id, runId: message.run_id };
      }
    }
    // Claude answers a task that ends with a native turn. Its terminal
    // task_updated arrives before the notification, and either can be first.
    const active = new Set(live.tasks.active().map((task) => task.taskId));
    if (before.some((task) => !active.has(task.taskId)) || (settled && !settled.task.ambient)) {
      live.lastNotificationSeq = live.messageSeq;
    }
    if (message.subtype !== "task_notification") return;
    const toolUseId = settled?.task.toolUseId ?? message.tool_use_id;
    if (!toolUseId) return;
    if (!settled) {
      const owner = live.toolRows.get(toolUseId)?.taskRun;
      if (!owner || owner.taskId !== message.task_id || owner.runId !== message.run_id) return;
    }
    const status = message.status === "completed" ? "completed" : message.status === "stopped" ? "cancelled" : "failed";
    await this.settleTaskToolCall(live, toolUseId, status, message.summary, message.resource_links);
  }

  /**
   * Commands go to the Actions panel; sub-agents go to the Sub-agents panel
   * as cards. A running sub-agent still keeps the thread working, so a change
   * in which ones run republishes the set even when its rows are unchanged.
   */
  private async publishTasks(live: LiveSession): Promise<void> {
    await this.recordSubAgents(live);
    await this.publishSubAgentActivity(live);
    const tasks = this.taskRows(live);
    const runningSubAgents = live.tasks.active().filter(isClaudeSubAgentTask).map((task) => task.taskId);
    // "[]" is the empty set, which `backgroundTaskThreadIds` reads.
    const key = tasks.length === 0 && runningSubAgents.length === 0 ? "[]" : JSON.stringify({ tasks, runningSubAgents });
    if (key === live.publishedTaskKey) return;
    live.publishedTasks = tasks;
    live.publishedTaskKey = key;
    await this.emit({ method: "thread/backgroundTasks/updated", params: { threadId: live.session.thread.id, tasks } });
  }

  /**
   * Publishes the sub-agent lines that changed. Only an event: the line is
   * command text that changes with every tool call, so it is never recorded
   * on the card. Each event names only what changed, so one tool call sends
   * one line however many sub-agents run.
   */
  private async publishSubAgentActivity(live: LiveSession): Promise<void> {
    const current = live.tasks.subAgentActivities();
    const changes = subAgentActivityChanges(live.publishedActivities, current);
    if (!changes) return;
    live.publishedActivities = new Map(current.map((line) => [line.monitorId, line.activity]));
    // A live line must never cost the task rows published after it.
    await this.emit({ method: "thread/subAgentActivity/updated", params: { threadId: live.session.thread.id, ...changes } })
      .catch((error: unknown) => claudeBackendLog.warn("Could not publish Claude sub-agent activity", error));
  }

  /**
   * Records the sub-agent cards that changed since the last record. A card
   * counts as recorded only once its write succeeds, so a failed write is
   * retried with the next task event or when the session closes.
   */
  private async recordSubAgents(live: LiveSession): Promise<void> {
    if (!this.options.recordSubAgents) return;
    const changed = live.tasks.takeChangedSubAgentCards().flatMap((card) => {
      const key = JSON.stringify(card);
      return live.recordedSubAgentKeys.get(card.monitorId) === key ? [] : [{ card, key }];
    });
    if (changed.length === 0) return;
    try {
      await this.options.recordSubAgents({
        threadId: live.session.thread.id, subAgents: changed.map(({ card }) => card),
      });
      for (const { card, key } of changed) live.recordedSubAgentKeys.set(card.monitorId, key);
    } catch (error) {
      live.tasks.retrySubAgentCards(changed.map(({ card }) => card));
      // A card is a view of the task; the task itself goes on.
      claudeBackendLog.warn("Could not record Claude sub-agents", { threadId: live.session.thread.id, error });
    }
  }

  /**
   * Publish the wakes Claude scheduled when the set changes, and re-read it
   * once the soonest wake stops holding the session open.
   */
  private async publishSessionWakes(live: LiveSession): Promise<void> {
    if (live.wakeExpiryTimer) clearTimeout(live.wakeExpiryTimer);
    live.wakeExpiryTimer = undefined;
    if (live.closing || live.closed) return;
    const wakes = live.sessionWakes.pending();
    const expiry = live.sessionWakes.nextExpiry();
    if (expiry !== undefined) {
      // A longer delay overflows setTimeout and fires at once; an early
      // timer only re-reads the wakes and arms again.
      live.wakeExpiryTimer = setTimeout(() => {
        live.wakeExpiryTimer = undefined;
        void this.publishSessionWakes(live).catch(() => {});
        // The pump re-checks whether anything still holds the session.
        live.wake.wake();
      }, Math.min(CLAUDE_WAKE_EXPIRY_MAX_DELAY_MS, Math.max(1_000, expiry - Date.now() + 1_000)));
      live.wakeExpiryTimer.unref?.();
    }
    const key = JSON.stringify(wakes);
    if (key === live.publishedWakeKey) return;
    live.publishedWakeKey = key;
    await this.emit({ method: "thread/sessionWakes/updated", params: { threadId: live.session.thread.id, wakes } });
  }

  private taskRows(live: LiveSession, tasks = live.tasks.actionTasks()): AppServerBackgroundTask[] {
    return tasks.map((task) => {
      const row = task.toolUseId ? live.toolRows.get(task.toolUseId) : undefined;
      const command = row?.entry.details[0]?.command?.rawCommand === "Code"
        ? "Code" : claudeShellCommand(row?.entry.details[0]);
      return claudeTaskRow(task, { cwd: live.session.cwd, ...(command !== undefined ? { command } : {}) });
    });
  }

  /**
   * A background Bash or Agent call answers at once with a placeholder; its
   * tool row stays running until the task's notification settles it, which
   * can be after the turn that made the call has ended.
   */
  private async settleTaskToolCall(
    live: LiveSession, toolUseId: string, status: "completed" | "cancelled" | "failed", summary: string, links?: unknown,
  ): Promise<void> {
    live.launchedToolUseIds.delete(toolUseId);
    live.detachedToolUseIds.delete(toolUseId);
    const threadId = live.session.thread.id;
    let row: { entry: AppServerThreadActivityEntry; turnId: string } | undefined = live.toolRows.get(toolUseId);
    // The owning call may already be archived when its files arrive.
    if (!row && status === "completed" && Array.isArray(links) && links.length) {
      const saved = (await this.store.transcript(threadId)).entryById(toolUseId);
      if (saved?.type === "activity" && saved.turn) row = { entry: { ...saved }, turnId: saved.turn.id };
    }
    if (!row) return;
    const { entry } = row;
    const files = status === "completed" ? claudeResourceFiles(entry.details[0]?.outputSource, links) : [];
    if (entry.status !== "in_progress"
      && (entry.status !== "completed" || !files.length || entry.details[0]?.outputFiles?.length)) return;
    entry.status = status;
    const command = claudeShellCommand(entry.details[0]);
    const toolCall = entry.details[0].command?.source === "tool" ? entry.details[0].command : undefined;
    const outputId = `${entry.id}:output`;
    const previous = command !== undefined || toolCall
      ? entry.details[0].command?.output
      : entry.details.find((detail) => detail.id === outputId)?.markdown;
    const output = [previous, summary].filter(Boolean).join("\n\n");
    if (command !== undefined) {
      entry.details = claudeCommandActivity({ id: entry.id, command, status: entry.status, output }).details;
    } else if (toolCall) {
      entry.details = [{
        ...entry.details[0], status: entry.status, command: { ...toolCall, ...(output ? { output } : {}) },
      }, ...entry.details.slice(1)];
    } else {
      entry.details = [...entry.details.filter((detail) => detail.id !== outputId).map((detail) => ({ ...detail, status })), {
        id: outputId, kind: entry.details[0].kind, label: `${entry.summary} output`, markdown: output, status,
      }];
    }
    if (files.length) entry.details[0] = { ...entry.details[0], outputFiles: files };
    if (live.turn && row.turnId === live.turn.turnId) {
      await this.appendTurnEntries(threadId, live.turn, [entry]);
    } else {
      live.toolRows.delete(entry.id);
      await this.appendAfterTurn(threadId, entry);
    }
    await this.emit({ method: "item/completed", params: { threadId, turnId: row.turnId, item: claudeActivityItem(entry, output) } });
  }

  /** Turns Claude scheduled for the thread in its live process, soonest first. */
  listSessionWakes(threadId: string): AppServerBackendWake[] {
    return this.sessions.get(threadId)?.sessionWakes.pending() ?? [];
  }

  /** Commands Claude is running for the thread. Its sub-agents are cards instead. */
  listBackgroundTasks(threadId: string): { supported: true; terminals: AppServerBackgroundTask[] } {
    return { supported: true, terminals: this.sessions.get(threadId)?.publishedTasks ?? [] };
  }

  /** Commands and sub-agents Claude is running for the thread. */
  activeTaskCount(threadId: string): number {
    return this.sessions.get(threadId)?.tasks.active().length ?? 0;
  }

  /**
   * Everything Claude continues the thread after, for Waiting For: its
   * commands and its sub-agents. Actions lists only the commands.
   */
  listWaitingTasks(threadId: string): AppServerBackgroundTask[] {
    const live = this.sessions.get(threadId);
    return live ? this.taskRows(live, live.tasks.active()) : [];
  }

  /** Whether Claude's live process is running the task. */
  runsTask(threadId: string, taskId: string): boolean {
    return this.sessions.get(threadId)?.tasks.active().some((task) => task.taskId === taskId) ?? false;
  }

  /** Stops one task. Claude reports the stop through the task's notification. */
  async stopBackgroundTask(threadId: string, taskId: string): Promise<boolean> {
    const live = this.sessions.get(threadId);
    if (!live?.query || !live.tasks.active().some((task) => task.taskId === taskId)) {
      throw new Error("Claude is not running that task.");
    }
    await live.query.stopTask(taskId);
    return true;
  }

  /**
   * Threads whose Claude process is still open. Between turns it runs only
   * background tasks, which the quit prompt and archive guards count as work.
   */
  liveSessionThreadIds(): string[] {
    return [...this.sessions.keys()];
  }

  hasLiveSession(threadId: string): boolean {
    return this.sessions.has(threadId);
  }

  /** Whether this thread has a running turn, session startup, rewind, or recovery in flight. */
  hasActiveOperation(threadId: string): boolean {
    const live = this.sessions.get(threadId);
    return Boolean(
      live?.turn
      || this.continuing.has(threadId)
      || (!live && this.starting.has(threadId))
      || this.rewinding.has(threadId)
      || this.rewindQueries.has(threadId)
      || this.recovering.has(threadId),
    );
  }

  /**
   * Threads running background commands or sub-agents. Each change to that
   * set emits `thread/backgroundTasks/updated`, including the clear when the
   * session closes, so navigation can follow it without polling.
   */
  backgroundTaskThreadIds(): string[] {
    return [...this.sessions]
      .filter(([, live]) => live.publishedTaskKey !== "[]")
      .map(([threadId]) => threadId);
  }

  /** Retrieve Claude's native title without holding up the active turn. */
  private async updateTitle(live: LiveSession, turn: RunningTurn, allowRequest = true): Promise<boolean> {
    const { session } = live;
    const threadId = session.thread.id;
    try {
      const current = await this.store.read(threadId);
      if (current.thread.titleSource === "explicit" || !session.sdkSessionId || live.controller.signal.aborted) return false;
      // Do not inspect a different account's session store. A session
      // reader would start a process at every turn's end for a title the
      // query's own title control also supplies.
      // The SDK may spawn Git in this workspace (with its own timeout).
      // Unlike query telemetry, this read cannot be cancelled by closing the
      // query. Keep it owned by the turn so shutdown cannot release the
      // workspace while an abandoned read still holds its directory open.
      let title: string | undefined;
      if (claudeSessionReadsSee(live.titleEnv)) {
        try {
          const info = await (this.options.getSessionInfo ?? (await loadClaudeAgentSdk()).getSessionInfo)(session.sdkSessionId, {
            dir: session.sdkSessionDir ?? session.cwd,
          });
          title = normalizeClaudeTitle(info?.customTitle);
        } catch {
          // Missing/unreadable metadata must not disable the query's native
          // title control, which always uses the correct session and account.
        }
      }
      const query = live.query as ClaudeTitleQuery;
      const disabled = ["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "CLAUDE_CODE_DISABLE_TERMINAL_TITLE"]
        .some((key) => ["1", "true", "yes", "on"].includes(live.titleEnv?.[key]?.trim().toLowerCase() ?? ""));
      const canRequest = await this.store.withMetadataMutation(threadId, async () => {
        const latest = await this.store.read(threadId);
        if (latest.thread.titleSource === "explicit") return false;
        const request = allowRequest && !title && !latest.titleGenerationAttempted && !disabled
          && typeof query.generateSessionTitle === "function" && Boolean(turn.titlePrompt?.trim()) && !live.controller.signal.aborted;
        // Persist the attempt before spending quota so failure/restart cannot
        // create a title request on every turn.
        if ((title || request) && !latest.titleGenerationAttempted) {
          latest.titleGenerationAttempted = true;
          await this.store.save(latest);
        }
        return request;
      });
      if (canRequest) title = await requestClaudeTitle(query, turn.titlePrompt!, live.controller.signal);
      if (title && !live.controller.signal.aborted) {
        const nextTitle = title;
        const changed = await this.store.withMetadataMutation(threadId, async () => {
          const latest = await this.store.read(threadId);
          if (latest.thread.titleSource === "explicit" || latest.thread.title === nextTitle) return false;
          latest.thread.title = nextTitle;
          latest.thread.titleSource = "derived";
          await this.store.save(latest);
          return true;
        });
        if (changed) {
          await this.emit({ method: "thread/name/updated", params: { threadId, threadName: nextTitle, titleSource: "derived" } });
        }
      }
      return canRequest;
    } catch {
      // Naming must not fail the actual turn. The local prompt name remains usable.
      return false;
    }
  }

  /**
   * `announce: "changed"` reports the limits only when they moved, for the
   * probes a running turn makes. Otherwise every probe is announced, changed
   * or not: it marks the turn's provider refresh as settled for listeners.
   */
  private async refreshUsage(live: LiveSession, options: { announce?: "always" | "changed" } = {}) {
    const since = this.planLimits.mark("claude");
    const usage = await claudeTelemetry(() => live.query!.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }));
    // A full probe can report a reset credit without changing the reset date.
    // Accept that decrease unless another reading overtook the request. A
    // failed or empty probe keeps the last good reading; only an account
    // Claude does not meter by subscription clears it.
    const limits = usage?.rate_limits_available && usage.rate_limits ? claudeRateLimits(usage) : [];
    if (usage && live.accountEpoch === this.launchEpoch) {
      if (usage.rate_limits_available && usage.rate_limits) {
        const extra = claudeExtraUsage(usage);
        this.observedExtraUsage = extra
          ? { epoch: live.accountEpoch, accountId: live.providerAccount?.accountId, extraUsage: extra }
          : undefined;
      } else if (!usage.rate_limits_available && claudeHasNoPlanLimits(this.installation)) {
        this.observedExtraUsage = undefined;
      }
    }
    let changed = false;
    if (limits.length > 0) changed = this.mergeRateLimits(limits, true, since);
    else if (usage && !usage.rate_limits_available && claudeHasNoPlanLimits(this.installation)) {
      changed = this.clearRateLimits();
    }
    if (options.announce !== "changed" || changed) {
      await this.emit({ method: "backend/providerStatus/updated", params: { backend: "claude" } });
    }
    return usage;
  }

  /**
   * Merge one reading into the account's limits; see PlanLimitStore. Each
   * CLI streams on its own schedule, so stream arrival does not establish
   * freshness. A probe carries its request revision and is precise; a stream
   * event is whole percent with its reset rounded up to the hour. Returns
   * whether the shown limits changed; a change is saved for the next launch.
   */
  private mergeRateLimits(reading: BackendRateLimitSummary[], precise: boolean, since?: number): boolean {
    const changed = this.planLimits.record("claude", {
      limits: reading.map(canonicalClaudeRateLimit), precise, since, resetToleranceMs: CLAUDE_RESET_TOLERANCE_MS,
      // A CLI names Fable only while its last request used Fable, so a Fable
      // reset shows first as a lower weekly window in another model's reading.
      creditsRenewTogether: claudeCreditsRenewTogether,
      // A probe is a reading of the account. A stream event names one or two
      // windows, and dates the rest as read now only when it names them all.
      ...(precise ? { dated: true } : {}),
    });
    if (changed) this.saveRateLimits();
    return changed;
  }

  /**
   * Claude puts a turn's usage on its result, so without these reports a
   * long turn shows no usage until it ends. Each is a usage probe and a
   * write of the turn's usage row, so they run at most once per interval and
   * only while Claude streams. The result's totals still settle the turn.
   */
  private scheduleLiveUsage(live: LiveSession, turn: RunningTurn): void {
    // Without a baseline the totals cannot be attributed to this turn.
    if (turn.needsUsageBaseline || turn.ending) return;
    const state = turn.liveUsage ??= { lastAt: turn.startedAt, again: false, stopped: false };
    if (state.stopped || state.timer) return;
    if (state.running) {
      state.again = true;
      return;
    }
    const interval = this.options.liveUsageIntervalMs ?? CLAUDE_LIVE_USAGE_INTERVAL_MS;
    state.timer = setTimeout(() => {
      state.timer = undefined;
      if (state.stopped || live.closed) return;
      state.lastAt = Date.now();
      state.running = this.reportLiveUsage(live, turn, state).finally(() => {
        state.running = undefined;
        if (!state.again) return;
        state.again = false;
        this.scheduleLiveUsage(live, turn);
      });
    }, Math.max(0, state.lastAt + interval - Date.now()));
    state.timer.unref?.();
  }

  private async reportLiveUsage(live: LiveSession, turn: RunningTurn, state: LiveUsageRefresh): Promise<void> {
    try {
      const usage = await this.refreshUsage(live, { announce: "changed" });
      const modelUsage = usage?.session?.model_usage;
      if (state.stopped || !claudeHasModelUsage(modelUsage)) return;
      // The totals are cumulative; the turn bills what grew since it began.
      // Each report replaces the last as the turn's usage.
      const tokenUsage = claudeTurnUsage(modelUsage, turn.usageBaseline);
      await this.emit({ method: "thread/tokenUsage/updated", params: {
        threadId: live.session.thread.id, turnId: turn.turnId, model: tokenUsage.model, tokenUsage,
      } });
    } catch (error) {
      // A live reading must never fail the turn.
      claudeBackendLog.warn("Could not report Claude usage during the turn", error);
    }
  }

  /** Stop live reports and wait out one in flight, so a final report comes last. */
  private async stopLiveUsage(turn: RunningTurn): Promise<void> {
    const state = turn.liveUsage;
    if (!state) return;
    state.stopped = true;
    if (state.timer) clearTimeout(state.timer);
    state.timer = undefined;
    await state.running;
  }

  /**
   * Installation checks are cached for the session, so a sign-in to another
   * account shows up here first. Limits from a different account are cleared.
   */
  private async checkAccount(live: LiveSession): Promise<void> {
    const info = await claudeTelemetry(() => live.query!.accountInfo());
    if (!info) return;
    const account = claudeAccountKey(info);
    const plan = info.subscriptionType?.trim() || undefined;
    if (live.usesProviderAuth && info.apiProvider === "firstParty" && info.email?.trim() && plan
      && live.accountEpoch === this.launchEpoch && this.sessions.get(live.session.thread.id) === live) {
      live.providerAccount = { accountId: claudeAccountId(info), planType: plan };
    }
    await this.loadRateLimits();
    // Another account's limits are cleared. A new plan changes each window's
    // allowance, so usage can fall within a window; limits only move forward,
    // so they start over and the next probe or stream event reads them again.
    // A file from before accounts were recorded is adopted, not discarded.
    if (this.planLimits.setAccount("claude", { account, plan })) this.saveRateLimits();
  }

  private async loadRateLimits(): Promise<void> {
    this.rateLimitsLoad ??= this.store.readRateLimits().then(({ limits, account, observedAt, plan }) => {
      // A reading taken since launch is newer than the file.
      this.planLimits.restore("claude", {
        limits: limits.map(canonicalClaudeRateLimit), account, plan, observedAt,
        resetToleranceMs: CLAUDE_RESET_TOLERANCE_MS,
      });
    });
    await this.rateLimitsLoad;
  }

  private available(): boolean {
    return isClaudeInstallationAvailable(this.installation);
  }

  /** Remembered limits describe a usable install; hide them while Claude is unavailable. */
  private shownRateLimits(): BackendRateLimitSummary[] | undefined {
    const limits = this.planLimits.limits("claude");
    return limits && (this.available() && !this.authObservation.expired ? limits : []);
  }

  /** An account Claude does not meter by plan has no limits. Returns whether that changed them. */
  private clearRateLimits(): boolean {
    this.observedExtraUsage = undefined;
    const changed = this.planLimits.clear("claude");
    if (changed) this.saveRateLimits();
    return changed;
  }

  private saveRateLimits(): void {
    const { limits, account, observedAt, plan } = this.planLimits.snapshot("claude") ?? { limits: [] };
    const reading = { observedAt, plan };
    this.rateLimitWrites = this.rateLimitWrites
      .then(() => this.store.saveRateLimits(limits, account, reading))
      .catch((error: unknown) => {
        claudeBackendLog.warn("Could not save Claude usage limits", error);
      });
  }

  /**
   * The account Claude's limits describe, as an opaque hash. Turns record it,
   * so a reading only ever joins the history of the account that ran them.
   * A new session reports its turn before Claude names the signed-in
   * account, so a thread's session is given a bounded wait for that check:
   * a sign-in to another account must not lend its first turn to the last.
   */
  async usageAccountKey(threadId?: string): Promise<string | undefined> {
    const live = threadId ? this.sessions.get(threadId) : undefined;
    if (live && !live.closed) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([live.accountChecked.promise, new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ACCOUNT_CHECK_WAIT_MS);
        timer.unref?.();
      })]);
      if (timer) clearTimeout(timer);
    }
    await this.loadRateLimits().catch(() => undefined);
    return this.planLimits.snapshot("claude")?.account;
  }

  confirmedUsageWindows() {
    return this.planLimits.confirmedWindows("claude");
  }

  /** The limits summary() shows, as a Usage Activity reading. */
  limitObservation(): UsageLimitObservation | undefined {
    const reading = this.planLimits.snapshot("claude");
    const observedAt = reading?.observedAt;
    const limits = this.shownRateLimits() ?? [];
    if (observedAt === undefined || limits.length === 0) return undefined;
    return {
      observedAt,
      provider: "anthropic",
      accountKey: reading?.account,
      planType: reading?.plan,
      limits: limits.map((limit) => ({
        name: limit.name, limitId: limit.limitId, usedPercent: limit.usedPercent,
        resetAt: limit.resetAt, windowMinutes: limit.windowMinutes,
        ...(limit.expires ? { expires: true } : {}),
      })),
    };
  }

  private scheduleContextRefresh(live: LiveSession): void {
    if (live.contextRefresh) {
      live.contextRefresh.again = true;
      return;
    }
    const refresh = { again: false, promise: Promise.resolve() };
    refresh.promise = (async () => {
      try {
        do {
          refresh.again = false;
          await this.refreshContext(live);
        } while (refresh.again && !live.closing);
      } catch {
        // A meter update must never fail the turn.
      } finally {
        live.contextRefresh = undefined;
      }
    })();
    live.contextRefresh = refresh;
  }

  private async refreshContext(live: LiveSession): Promise<void> {
    const { session } = live;
    const context = await claudeTelemetry(() => live.query!.getContextUsage({ detail: "summary" }));
    // Claude omits the listing when no skill takes context.
    if (context) this.skillEvidenceByCwd.set(session.cwd, context.skills?.skillFrontmatter ?? []);
    if (!context || !Number.isFinite(context.totalTokens) || !(context.totalTokens >= 0)
      || !Number.isFinite(context.maxTokens) || !(context.maxTokens > 0)) return;
    session.contextWindow = { usedTokens: context.totalTokens, modelContextWindow: context.maxTokens };
    live.contextWindow = session.contextWindow;
    await this.emit({ method: "thread/contextWindow/updated", params: {
      threadId: session.thread.id, turnId: live.turn?.turnId ?? live.lastTurnId, ...session.contextWindow,
    } });
  }

  private async publishCommands(session: ClaudeSession, commands: readonly SlashCommand[]): Promise<void> {
    const previous = this.catalogByCwd.get(session.cwd);
    const catalog = await this.updateCatalog(session.cwd, commands);
    if (!catalog) return;
    await this.emit({ method: "thread/availableCommands/updated", params: { threadId: session.thread.id, commands: catalog.commands } });
    // A composer that already holds this folder's skills asks again.
    if (JSON.stringify(previous?.skills ?? []) !== JSON.stringify(catalog.skills)) {
      await this.emit({ method: "skills/changed", params: { cwd: session.cwd, reason: "claude-commands" } });
    }
  }

  /**
   * Split the folder's command rows into `/` commands and `$` skills, from the
   * rows and skill listing Claude last reported. Rows that list nothing are
   * ignored, so an empty answer never replaces a known list. A probe's rows
   * were read before any live report that overlaps them, so a probe fills an
   * empty folder only and never makes a live report look stale.
   */
  private async updateCatalog(
    cwd: string,
    commands: readonly SlashCommand[],
    options: { probe?: boolean } = {},
  ): Promise<ClaudeCommandCatalog | undefined> {
    const evidence = this.skillEvidenceByCwd.get(cwd) ?? [];
    const names = claudeSkillFileCandidates(commands, this.terminalCommands, evidence);
    const version = (this.catalogVersions.get(cwd) ?? 0) + (options.probe ? 0 : 1);
    this.catalogVersions.set(cwd, version);
    const skillFiles = names.length > 0 ? await this.findSkillFiles(cwd, names) : undefined;
    const catalog = claudeCommandCatalog({ commands, terminalCommands: this.terminalCommands, skillEvidence: evidence, skillFiles });
    if (catalog.commands.length === 0 && catalog.skills.length === 0) return undefined;
    // A live report that arrived during the lookup is fresher; keep its catalog.
    if (this.catalogVersions.get(cwd) === version && !(options.probe && this.catalogByCwd.has(cwd))) {
      this.catalogByCwd.set(cwd, catalog);
    }
    return catalog;
  }

  private async findSkillFiles(cwd: string, names: readonly string[]): Promise<Map<string, ClaudeSkillFile>> {
    try {
      const env = await this.launchEnvironment();
      if (this.options.findSkillFiles) return await this.options.findSkillFiles({ cwd, env, names });
      const configDir = path.dirname((this.options.claudeSettingsPath ?? claudeUserSettingsPath)(env));
      return await findClaudeSkillFiles({ cwd, configDir, names });
    } catch {
      return new Map();
    }
  }

  /** The prompt with its `$skill` mentions in the form Claude starts skills from. */
  private claudePrompt(cwd: string, input: AppServerTurnInputItem[]): AppServerTurnInputItem[] {
    const skills = this.catalogByCwd.get(cwd)?.skills;
    return claudeSkillPrompt(input, skills && new Set(skills.map((skill) => skill.name)));
  }

  /**
   * Whether observed slash commands allow `/compact` for this thread without
   * spawning an extra metadata probe process.
   */
  async supportsCompactCommand(threadId: string): Promise<boolean> {
    const cwd = await this.store.read(threadId).then((session) => session.cwd, () => undefined);
    const known = cwd ? this.catalogByCwd.get(cwd)?.commands : undefined;
    return isClaudeCompactCommandAvailable(known, this.terminalCommands);
  }

  /** Slash commands for a thread or a launchpad folder, without its skills. */
  async listCommands(params: { threadId?: string; cwd?: string }): Promise<AppServerAvailableCommandSummary[]> {
    return (await this.listCatalog(params)).commands;
  }

  /**
   * Slash commands and skills for a thread or a launchpad folder. A folder
   * Claude has not reported for yet is asked once, through a session that
   * receives no prompt. A failed probe waits a minute before the next try, so
   * a `/` typed while the CLI is broken cannot spawn a process per keystroke;
   * `refresh` is the operator asking, and skips that wait. An answer with no
   * list because Claude could not be read carries `error`, so a viewer never
   * takes it for a folder without skills.
   */
  async listCatalog(params: { threadId?: string; cwd?: string; refresh?: boolean }): Promise<ClaudeCommandCatalog & { error?: string }> {
    const cwd = (params.threadId ? await this.store.read(params.threadId).then((session) => session.cwd, () => undefined) : undefined)
      ?? params.cwd;
    const empty: ClaudeCommandCatalog = { commands: [], skills: [] };
    if (!cwd) return empty;
    const known = this.catalogByCwd.get(cwd);
    if (known) return known;
    const inFlight = this.commandProbes.get(cwd);
    if (inFlight) return await inFlight;
    const failed = { ...empty, error: CLAUDE_CATALOG_UNAVAILABLE };
    const failedAt = this.commandProbeFailedAt.get(cwd);
    // A clock that moved back leaves a negative age, which ends the wait.
    const failureAge = failedAt === undefined ? undefined : Date.now() - failedAt;
    if (!params.refresh && failureAge !== undefined && failureAge >= 0 && failureAge < COMMAND_PROBE_COOLDOWN_MS) return failed;
    const startedAt = Date.now();
    const probe = (async () => {
      try {
        const { executable } = await this.requireInstallation();
        const env = await this.launchEnvironment();
        const { readCommands } = this.options;
        const { commands, skills } = this.options.readCatalog
          ? await this.options.readCatalog({ executable, env, cwd })
          : readCommands
            ? { commands: await readCommands({ executable, env, cwd }), skills: [] }
            : await readClaudeCatalog({ executable, env, cwd });
        // A live turn may have reported while the probe ran; it is fresher.
        const fresher = this.catalogByCwd.get(cwd);
        if (fresher) return fresher;
        if (!this.skillEvidenceByCwd.has(cwd)) this.skillEvidenceByCwd.set(cwd, skills);
        const catalog = await this.updateCatalog(cwd, commands, { probe: true });
        const listed = this.catalogByCwd.get(cwd) ?? catalog;
        if (!listed) {
          // Keep a blank probe's listing from sorting the next probe's rows.
          if (this.skillEvidenceByCwd.get(cwd) === skills) this.skillEvidenceByCwd.delete(cwd);
          throw new Error("Claude Code listed no commands or skills.");
        }
        this.commandProbeFailedAt.delete(cwd);
        return listed;
      } catch (error) {
        // A live turn's report stands even though the probe beside it failed.
        const reported = this.catalogByCwd.get(cwd);
        if (reported) return reported;
        this.commandProbeFailedAt.set(cwd, Date.now());
        if (!this.closing) {
          claudeBackendLog.error("Could not list Claude commands and skills", {
            cwd, elapsedMs: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error),
          });
        }
        return failed;
      } finally {
        this.commandProbes.delete(cwd);
      }
    })();
    this.commandProbes.set(cwd, probe);
    return await probe;
  }

  /**
   * The thread's MCP servers. A running turn answers from its own session,
   * which also holds the PwrAgent servers the turn added. An idle thread has
   * no session, so Claude Code is asked once for its own config's servers.
   */
  async listMcpServers(threadId: string): Promise<CodexMcpServerSummary[]> {
    const query = this.sessions.get(threadId)?.query;
    let servers: McpServerStatus[];
    if (query) {
      servers = await query.mcpServerStatus();
    } else {
      // Share a probe already in flight, so reopening the panel does not
      // start another Claude Code process and another set of MCP servers.
      let probe = this.mcpServerProbes.get(threadId);
      if (!probe) {
        probe = (async () => {
          try {
            const { cwd } = await this.store.read(threadId);
            const { executable } = await this.requireInstallation();
            const env = await this.launchEnvironment();
            return await (this.options.readMcpServers ?? readClaudeMcpServerStatus)({ executable, env, cwd });
          } finally {
            this.mcpServerProbes.delete(threadId);
          }
        })();
        this.mcpServerProbes.set(threadId, probe);
      }
      servers = await probe;
    }
    return servers.map((server) => ({
      name: server.name,
      authStatus: server.status === "needs-auth" ? "notLoggedIn" as const : "unsupported" as const,
      startupStatus: server.status === "connected" ? "ready" as const : server.status === "pending" ? "starting" as const : "failed" as const,
      startupError: server.error,
      tools: server.tools?.map((tool) => tool.name) ?? [],
    }));
  }

  private async consumeCompleteMessage(message: SDKMessage, live: LiveSession, turn: RunningTurn): Promise<void> {
    const threadId = live.session.thread.id;
    const turnId = turn.turnId;
    if (message.type === "system" && message.subtype === "local_command_output") {
      const createdAt = Date.now();
      const entry: AppServerThreadMessageEntry = {
        type: "message", id: message.uuid, role: "assistant", text: message.content, createdAt, turn: { id: turnId, status: "in_progress" },
      };
      turn.entries.set(entry.id, entry);
      await this.appendTurnEntries(threadId, turn, [entry]);
      await this.emit({ method: "item/completed", params: {
        threadId, turnId, item: { id: entry.id, type: "agentMessage", text: entry.text, startedAtMs: createdAt },
      } });
    }
    if (message.type === "assistant" && (!message.parent_tool_use_id || turn.codeToolUseIds.has(message.parent_tool_use_id))) {
      if (!message.parent_tool_use_id) {
        await this.applyReasoningMutation(threadId, turn, turn.reasoning.onMessageStart(message.message.id));
        const text = message.message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
        let emittedText = false;
        for (const block of message.message.content) {
          if (block.type === "thinking" || block.type === "redacted_thinking") {
            await this.applyReasoningMutation(threadId, turn, turn.reasoning.onAssistantBlock(message.message.id, block));
            continue;
          }
          if (block.type === "text" && text && !emittedText) {
            emittedText = true;
            // A later text block of the same message must extend, not replace,
            // the text an earlier block completed.
            // Streamed deltas already include the current block. Only completed
            // blocks may contribute to the prefix when its final frame arrives.
            const completed = turn.completedMessageText.get(message.message.id);
            const prior = completed ? `${completed}\n` : "";
            turn.completedMessageText.set(message.message.id, prior + text);
            const createdAt = turn.entries.get(message.message.id)?.createdAt ?? Date.now();
            const entry: AppServerThreadMessageEntry = {
              type: "message", id: message.message.id, role: "assistant", text: prior + text, createdAt, turn: { id: turnId, status: "in_progress" },
            };
            turn.entries.set(entry.id, entry);
            await this.appendTurnEntries(threadId, turn, [entry]);
            await this.emit({ method: "item/completed", params: { threadId, turnId, item: { id: entry.id, type: "agentMessage", text: entry.text, startedAtMs: createdAt } } });
          }
        }
      }
      const mcpToolNames = claudeMcpToolNames(message);
      for (const block of message.message.content) {
        if (block.type !== "tool_use") continue;
        const report = block.name === CLAUDE_REPORT_FINDINGS_TOOL ? parseClaudeFindingsReport(block.input) : undefined;
        if (report) {
          // The CLI validates the call before it runs it, and the model retries
          // a rejected one. The card waits for the result, so a retry is not a
          // second review.
          turn.pendingReports.set(block.id, { report, model: message.message.model, input: block.input });
          continue;
        }
        if (isClaudeChecklistTool(block.name)) turn.pendingChecklistCalls.set(block.id, block.name);
        // The checklist is the turn's plan, which the transcript and the
        // live work rail show as one card. An emptied list keeps a tool row.
        const steps = block.name === CLAUDE_TODO_TOOL ? claudeTodoSteps(block.input) : undefined;
        if (steps?.length) {
          await this.publishPlan(live, turn, { steps });
          continue;
        }
        // A plan turn's proposal is a plan card, like Codex's, not a tool row.
        const proposal = block.name === CLAUDE_EXIT_PLAN_TOOL ? (block.input as { plan?: unknown }).plan : undefined;
        if (typeof proposal === "string" && proposal.trim()) {
          await this.publishProposedPlan(live, turn, block.id, proposal.trim());
          continue;
        }
        const input = block.input as Record<string, unknown>;
        const command = block.name === "Bash" && typeof input.command === "string" ? input.command : undefined;
        const script = !message.parent_tool_use_id && block.name === "REPL" && typeof input.code === "string"
          ? input.code : undefined;
        if (script !== undefined) turn.codeToolUseIds.add(block.id);
        const preview = script === undefined ? undefined : script.slice(0, 4000)
          + (script.length > 4000 ? "\n[Script truncated at 4000 characters]" : "");
        const params = { id: block.id, name: script !== undefined ? "Code" : block.name,
          input: script !== undefined ? { code: preview } : input, status: "in_progress" as const };
        const detail = command === undefined ? claudeToolDetail(params) ?? claudeToolCallDetail(params) : undefined;
        const activity: AppServerThreadActivityEntry = {
          ...(command !== undefined
            ? claudeCommandActivity({ id: block.id, command, status: "in_progress" })
            : { type: "activity" as const, id: block.id, summary: detail!.label, status: "in_progress" as const, details: [detail!] }),
          createdAt: Date.now(), turn: { id: turnId },
        };
        const source = claudeOutputSource(block.name, input, mcpToolNames?.get(block.id));
        if (source) activity.details[0].outputSource = source;
        turn.entries.set(block.id, activity);
        if (CLAUDE_ARTIFACT_TOOLS.has(block.name)) {
          turn.artifactCalls.set(block.id, { action: claudeArtifactAction(block.name, input), input });
        }
        // A task this call starts can outlive the turn.
        live.toolRows.set(block.id, { entry: activity, turnId, toolName: block.name });
        await this.appendTurnEntries(threadId, turn, [activity]);
        const item = {
          id: block.id, status: "in_progress",
          ...(command !== undefined ? { type: "commandExecution", command }
            : { type: "dynamicToolCall", arguments: params.input,
              toolName: detail?.command?.source === "tool" ? detail.command.rawCommand : block.name }),
        };
        await this.emit({ method: "item/started", params: { threadId, turnId, item } });
      }
    }
  }

  private async consumeToolResults(message: SDKUserMessage, live: LiveSession, turn: RunningTurn | undefined): Promise<void> {
    const threadId = live.session.thread.id;
    const content = message.message.content;
    if (live.detachedToolUseIds.size && message.origin?.kind === "task-notification" && !message.origin.subkind) {
      if (typeof content === "string") await this.consumeDetachedNotification(live, content);
      else {
        for (const block of content) {
          if (block.type === "text") await this.consumeDetachedNotification(live, block.text);
        }
      }
    }
    if (!Array.isArray(content)) return;
    const results = content.filter((block) => block.type === "tool_result");
    // The SDK metadata belongs to the envelope. A batched result has no unique owner.
    const singleToolResult = results.length === 1 ? message.tool_use_result : undefined;
    for (const block of results) {
      const row = live.toolRows.get(block.tool_use_id);
      const detached = live.detachedToolUseIds.has(block.tool_use_id);
      const webCall = row?.toolName === "WebFetch" || row?.toolName === "WebSearch";
      // A task notification can finish a call before its launch receipt arrives.
      // Its terminal output and item/completed event already belong to this row.
      if ((!turn && !detached) || (row && row.entry.status !== "in_progress")) continue;
      if (!block.is_error && webCall
        && (message.tool_use_result as { detachedToolCall?: unknown } | undefined)?.detachedToolCall === true) {
        // The invocation already shows as running. The placeholder has no output.
        live.detachedToolUseIds.add(block.tool_use_id);
        if (turn) live.taskTurnIds.set(block.tool_use_id, turn.turnId);
        continue;
      }
      const turnId = detached && row ? row.turnId : turn?.turnId;
      if (!turnId) continue;
      const pendingReport = turn?.pendingReports.get(block.tool_use_id);
      if (turn && pendingReport) {
        turn.pendingReports.delete(block.tool_use_id);
        if (!block.is_error) {
          await this.reportFindings({
            threadId, turnId, turn, toolUseId: block.tool_use_id,
            report: pendingReport.report, model: pendingReport.model,
          });
          turn.hasCompletedToolActivity = true;
          continue;
        }
        // A rejected report stays visible as the failed tool call it was.
        const detail = claudeToolCallDetail({
          id: block.tool_use_id, name: CLAUDE_REPORT_FINDINGS_TOOL,
          input: pendingReport.input as Record<string, unknown>, status: "in_progress",
        });
        turn.entries.set(block.tool_use_id, {
          type: "activity", id: block.tool_use_id, summary: detail.label, status: "in_progress",
          details: [detail], createdAt: Date.now(), turn: { id: turnId },
        });
      }
      const entry = detached ? row?.entry : turn?.entries.get(block.tool_use_id);
      if (entry?.type !== "activity") continue;
      // A background launch answers with a placeholder. The task's
      // notification completes the row.
      // A task start can also precede its tool row. Bind it at the launch
      // result using the same lookup that recognizes a background call.
      const background = !detached && !block.is_error ? live.tasks.backgroundTaskForToolUse(block.tool_use_id) : undefined;
      if (row && background?.runId) row.taskRun = { taskId: background.taskId, runId: background.runId };
      const launchedTask = !detached && !block.is_error
        && (background !== undefined || claudeBackgroundLaunch(message.tool_use_result));
      if (launchedTask) live.launchedToolUseIds.add(block.tool_use_id);
      else if (!detached) live.tasks.settleForeground(block.tool_use_id);
      entry.status = block.is_error ? "failed" : launchedTask ? "in_progress" : "completed";
      const checklistTool = !detached && turn?.pendingChecklistCalls.get(block.tool_use_id);
      if (turn && checklistTool) {
        turn.pendingChecklistCalls.delete(block.tool_use_id);
        if (singleToolResult !== undefined && !block.is_error && !launchedTask) {
          const listId = live.titleEnv?.CLAUDE_CODE_TASK_LIST_ID || live.session.sdkSessionId || threadId;
          turn.checklist ??= new ClaudeChecklist((await this.store.transcript(threadId)).checklist(listId));
          const change = turn.checklist.apply(checklistTool, singleToolResult);
          if (change) await this.publishPlan(live, turn, turn.checklist.plan(listId), change === "snapshot" ? undefined : change);
        }
      }
      // An image block is drawn on the row, never shown as its base64.
      const { text: output, images } = claudeToolResultContent(block.content, entry.summary);
      const command = claudeShellCommand(entry.details[0]);
      const toolCall = entry.details[0].command?.source === "tool" ? entry.details[0] : undefined;
      // A successful publish links to its page, and a successful edit shows
      // its diff, instead of the tool's acknowledgement.
      const artifactCall = turn?.artifactCalls.get(block.tool_use_id);
      const artifactAction = artifactCall?.action;
      const artifact = artifactCall !== undefined && !block.is_error
        ? claudeArtifactResult(entry.details[0], artifactCall.action, message.tool_use_result, artifactCall.input) : undefined;
      // An artifact result written for the model stays out of the row.
      const hideOutput = artifactAction !== undefined && !block.is_error
        && !claudeArtifactShowsOutput(artifactAction, message.tool_use_result);
      const edit = entry.details[0].kind === "write" && !block.is_error && artifactAction === undefined
        ? claudeFileDiff(message.tool_use_result, live.session.cwd) : undefined;
      if (artifact) {
        entry.summary = artifact.label;
        if (artifact.artifact) {
          entry.artifacts = [{
            ...artifact.artifact,
            ...(typeof entry.createdAt === "number" ? { touchedAt: entry.createdAt } : {}),
          }];
        }
      }
      // The invocation was recorded while the call ran; it takes the call's final status.
      entry.details = [{ ...artifact ?? entry.details[0], status: entry.status }, ...entry.details.slice(1)];
      if (command !== undefined) {
        const details = claudeCommandActivity({ id: entry.id, command, status: entry.status, output }).details;
        entry.details = images.length ? [{ ...details[0], images }, ...details.slice(1)] : details;
      } else if (toolCall?.command) {
        entry.details = [{
          ...toolCall, status: entry.status,
          command: { ...toolCall.command, ...(output ? { output } : {}) },
          ...(images.length ? { images } : {}),
        }, ...entry.details.slice(1)];
      } else if (edit) {
        entry.details = [{ ...entry.details[0], status: entry.status, fileDiff: edit.fileDiff }];
        if (turn && edit.diff) {
          turn.fileDiffs.push(edit.diff);
          await this.emit({ method: "turn/diff/updated", params: { threadId, turnId, diff: claudeTurnDiff(turn.fileDiffs) } });
        }
      } else if (!hideOutput) {
        // Keep the invocation when updating generic tools, too.
        const outputId = `${entry.id}:output`;
        entry.details = [...entry.details.filter((detail) => detail.id !== outputId), {
          id: outputId, kind: entry.details[0].kind, label: `${entry.summary} output`,
          ...(output || !images.length ? { markdown: output } : {}),
          ...(images.length ? { images } : {}),
          status: entry.status,
        }];
      }
      const files = !block.is_error && !launchedTask ? claudeResultFiles(entry.details[0].outputSource, singleToolResult) : [];
      if (files.length) entry.details[0] = { ...entry.details[0], outputFiles: files };
      if (detached) {
        live.detachedToolUseIds.delete(entry.id);
        live.lastNotificationSeq = live.messageSeq;
      }
      if (turn && turn.turnId === turnId) {
        await this.appendTurnEntries(threadId, turn, [entry]);
        turn.hasCompletedToolActivity = true;
      } else {
        await this.appendAfterTurn(threadId, entry);
        live.toolRows.delete(entry.id);
      }
      if (launchedTask) continue;
      await this.emit({
        method: "item/completed",
        params: { threadId, turnId, item: claudeActivityItem(entry, hideOutput ? undefined : output, images) },
      });
    }
  }

  private async publishPlan(
    live: LiveSession, turn: RunningTurn,
    plan: { steps: AppServerThreadPlanStep[]; claudeChecklist?: ClaudeChecklistPlan["claudeChecklist"] },
    delta?: ClaudeChecklistDelta,
  ): Promise<void> {
    const threadId = live.session.thread.id;
    const id = `plan:${turn.turnId}`;
    const previous = turn.entries.get(id);
    const entry: AppServerThreadPlanEntry = {
      type: "plan", id, createdAt: previous?.createdAt ?? Date.now(), ...plan, turn: { id: turn.turnId },
    };
    const { claudeChecklist } = plan;
    const saved = turn.savedEntries.get(id);
    const nativePlan = typeof saved === "object" && saved === previous
      && saved.claudeChecklist.listId === claudeChecklist?.listId ? saved : undefined;
    // Whole-list results can confirm the last update. A delta already identifies a change.
    if (!delta && nativePlan && claudeChecklist && nativePlan.steps.length === plan.steps.length
      && plan.steps.every((step, index) => step.step === nativePlan.steps[index].step
        && step.status === nativePlan.steps[index].status
        && claudeChecklist.taskIds[index] === nativePlan.claudeChecklist.taskIds[index])) return;
    turn.entries.set(id, entry);
    if (delta && nativePlan) {
      await this.store.appendChecklistDelta(threadId, { type: "pwragent_checklist_delta", id, change: delta });
      turn.savedEntries.set(id, claudeSavedEntryVersion(entry));
    } else {
      await this.appendTurnEntries(threadId, turn, [entry]);
    }
    if (claudeChecklist) {
      if (nativePlan && delta) {
        const append = plan.steps.length > nativePlan.steps.length;
        const index = append ? nativePlan.steps.length : nativePlan.claudeChecklist.taskIds.indexOf(delta.taskId);
        markPlanSteps(plan.steps, nativePlan.steps, { index, remove: append ? 0 : 1 });
      } else {
        markPlanSteps(plan.steps);
      }
    }
    await this.emit({ method: "turn/plan/updated", params: { threadId, turnId: turn.turnId, plan: { steps: plan.steps } } });
  }

  /** The plan a plan-mode turn proposes, shown for the operator to accept by replying. */
  private async publishProposedPlan(live: LiveSession, turn: RunningTurn, id: string, markdown: string): Promise<void> {
    const threadId = live.session.thread.id;
    const entry: AppServerThreadPlanEntry = {
      type: "plan", id, createdAt: Date.now(), markdown, steps: [], turn: { id: turn.turnId },
    };
    turn.entries.set(id, entry);
    await this.appendTurnEntries(threadId, turn, [entry]);
    await this.emit({ method: "item/completed", params: {
      threadId, turnId: turn.turnId, item: { id, type: "plan", text: markdown },
    } });
  }

  /**
   * Claude's own notices: compaction, retries, refusals, and denials. Each
   * shows in the transcript without a toast; compaction and a refusal also
   * stay in the thread's history.
   */
  private async consumeNotice(message: SDKMessage, live: LiveSession, turn: RunningTurn | undefined, streamMessageId: string): Promise<void> {
    if (message.type !== "system" && message.type !== "assistant" && message.type !== "stream_event" && message.type !== "conversation_reset") return;
    const threadId = live.session.thread.id;
    // A warning that is also recorded carries its stored row, so the live
    // transcript shows that row and a later read replaces it in place.
    const warn = async (text: string, entry?: AppServerThreadActivityEntry) => {
      await this.emit({ method: "warning", params: {
        threadId, message: text, presentation: "activity-only", ...(entry ? { entry } : {}),
      } });
    };
    const noticeEntry = (summary: string, label: string, tone?: "warning", noticeId: string = message.uuid) => {
      const id = `notice:${noticeId}`;
      const entry: AppServerThreadActivityEntry = {
        type: "activity", id, summary, status: "completed", ...(tone ? { tone } : {}),
        details: [{ id: `${id}:detail`, kind: "read", label, status: "completed" }],
        createdAt: turn?.entries.get(id)?.createdAt ?? Date.now(), turn: { id: turn?.turnId ?? live.lastTurnId },
      };
      return entry;
    };
    const store = async (entry: AppServerThreadActivityEntry) => {
      if (turn) {
        await this.appendTurnEntries(threadId, turn, [entry]);
        turn.entries.set(entry.id, entry);
      } else {
        await this.appendAfterTurn(threadId, entry);
      }
    };
    const record = async (summary: string, label: string, tone?: "warning", noticeId?: string) => {
      const entry = noticeEntry(summary, label, tone, noticeId);
      await store(entry);
      return entry;
    };
    if (message.type === "conversation_reset") {
      const text = "Claude reset its conversation. Earlier messages remain in this thread’s history.";
      await warn(text, await record("Claude reset the conversation", text));
      return;
    }
    if (message.type === "assistant" || message.type === "stream_event") {
      // An intermediate response limit can trigger the CLI's automatic
      // continuation. Only the final result decides the turn's outcome.
      const limitedMessageId = message.type === "assistant"
        ? message.message.stop_reason === "max_tokens" ? message.message.id : undefined
        : message.event.type === "message_delta" && message.event.delta.stop_reason === "max_tokens" ? streamMessageId : undefined;
      const noticeId = `output-limit:${limitedMessageId}`;
      if (!message.parent_tool_use_id && limitedMessageId && !turn?.entries.has(`notice:${noticeId}`)) {
        const text = "Claude reached the output token limit. Waiting for Claude to continue or report a final result.";
        await warn(text, await record("Reached output token limit", text, "warning", noticeId));
      }
      return;
    }
    switch (message.subtype) {
      case "compact_boundary": {
        this.releaseSdkCompaction(threadId, turn);
        const { trigger, pre_tokens: before, post_tokens: after } = message.compact_metadata;
        const tokens = after !== undefined
          ? `${before.toLocaleString()} → ${after.toLocaleString()} tokens`
          : `${before.toLocaleString()} tokens summarized`;
        const label = trigger === "auto" ? `${tokens}, automatically` : tokens;
        await record("Compacted context", label);
        // The usage ledger counts a compaction item and `thread/compacted`
        // as one boundary only when both carry the same item id.
        const itemId = `notice:${message.uuid}`;
        if (turn) {
          // The transcript keeps its rows across compaction, so the stored
          // row is shown live under its own id rather than by a reread.
          await this.emit({ method: "item/completed", params: {
            threadId, turnId: turn.turnId,
            item: { id: itemId, type: "contextCompaction", text: label },
          } });
        }
        await this.emit({ method: "thread/compacted", params: { threadId, itemId } });
        return;
      }
      case "init": {
        if (!message.plugin_errors?.length) return;
        const errors = message.plugin_errors.map((error) => {
          const name = error.plugin.replace(/[\p{Cc}\p{Cf}]/gu, "").slice(0, 200);
          return `${name}: ${error.message.trim() || error.type}`;
        });
        const text = `Claude reported plugin load errors:\n${errors.join("\n")}`;
        await warn(text, await record("Claude plugin load errors", text, "warning"));
        return;
      }
      case "session_writes_lost": {
        const what = message.lost.map((kind) => kind === "global_config" ? "global configuration" : kind).join(" and ");
        const sessions = message.transcript_session_ids?.join(", ");
        const text = `Claude could not save ${what} (${message.error_code}).`
          + (sessions ? ` Resuming these sessions may omit messages: ${sessions}.` : "");
        // Warn before saving: the save can fail for the same reason.
        const entry = noticeEntry("Claude could not save session data", text, "warning");
        await warn(text, entry);
        await store(entry).catch((error: unknown) => {
          claudeBackendLog.warn("Could not persist Claude's write-loss warning", { threadId, error });
        });
        return;
      }
      case "status":
        // Permission changes also carry a null status, independent of compaction.
        if (message.compact_result || message.status === "requesting"
          || (message.status === null && !message.permissionMode)) {
          this.releaseSdkCompaction(threadId, turn);
        } else if (turn && message.status === "compacting") {
          turn.sdkCompacting = true;
        }
        if (message.compact_result === "failed") {
          const text = `Claude could not compact the conversation.${message.compact_error ? ` ${message.compact_error}` : ""}`;
          await warn(text, await record("Claude compaction failed", text, "warning"));
          return;
        }
        if (message.status === "compacting") await warn("Claude is compacting the conversation.");
        return;
      case "api_retry": {
        const status = message.error_status ? ` (HTTP ${message.error_status})` : "";
        const delay = Math.max(1, Math.round(message.retry_delay_ms / 1000));
        await warn(`A Claude API request failed${status}. Retrying in ${delay}s, attempt ${message.attempt} of ${message.max_retries}.`);
        return;
      }
      case "permission_denied":
        // decision_reason is written for people; message is the model's tool result.
        await warn(`Claude could not use ${message.tool_name}: ${message.decision_reason?.trim() || message.message}`);
        return;
      case "informational": {
        const text = message.content.trim();
        if (message.prevent_continuation && turn) {
          turn.resultFailure = text || "Claude stopped execution without providing a reason.";
        }
        if (!text) return;
        // Recovery banners can explain an otherwise silent output-limit retry.
        // They are plain text; feature tags are not a stable control protocol.
        const noticeId = message.tool_use_id ? `informational:tool:${message.tool_use_id}` : message.uuid;
        await warn(text, await record(
          text, text, message.level === "warning" || message.prevent_continuation ? "warning" : undefined, noticeId,
        ));
        return;
      }
      case "model_refusal_fallback": {
        const text = message.content.trim()
          || `${message.original_model} declined the request; Claude used ${message.fallback_model} instead.`;
        await warn(text, await record(`Switched to ${message.fallback_model}`, text, "warning"));
        return;
      }
      case "model_refusal_no_fallback": {
        const text = message.content.trim() || `${message.original_model} declined the request.`;
        await warn(text, await record("Model declined the request", text, "warning"));
        return;
      }
      case "notification":
        if (message.priority !== "low" && message.text.trim()) await warn(message.text.trim());
        return;
      default:
        return;
    }
  }

  /**
   * A findings report is the review card, not a tool row. Its tool result is
   * a count, which nothing renders. A re-report after fixes updates the
   * review it repeats; one that repeats no earlier review is a new review.
   */
  private async reportFindings(params: {
    threadId: string; turnId: string; turn: RunningTurn; toolUseId: string;
    report: ClaudeFindingsReport; model?: string;
  }): Promise<void> {
    const { threadId, turnId, turn, report } = params;
    const session = await this.store.read(threadId);
    if (isClaudeOutcomeReport(report)) {
      const previous = [...turn.entries.values()].findLast((entry): entry is AppServerThreadReviewEntry =>
        entry.type === "review" && entry.reviewer?.backend === "claude" && entry.output !== undefined
        && entry.id !== params.toolUseId)
        ?? (await this.store.transcript(threadId)).lastReview(params.toolUseId);
      // A re-report in the review's own turn repeats it; a later one must
      // also name one of its findings' locations.
      const outcomes = previous ? matchClaudeFindingOutcomes(reviewEntryFindings(previous), report, session.cwd, {
        trustPosition: previous.turn?.id === turnId,
      }) : [];
      if (previous && outcomes.length > 0) {
        await this.emit({ method: "thread/review/outcomesReported", params: {
          threadId, turnId, reviewId: previous.id, outcomes,
        } });
        return;
      }
    }
    const output = claudeReviewOutput(report, session.cwd);
    let context: AppServerReviewContext | undefined;
    try {
      // Claude's report names no pull request, so the prompt says which it covered.
      const pullRequests = parseClaudeCodeReviewPullRequests(turn.titlePrompt);
      context = await this.options.resolveReviewContext?.({
        threadId, cwd: session.cwd, ...(pullRequests.length > 0 ? { pullRequests } : {}),
        ...(claudeCodeReviewReadsWorkingTree(turn.titlePrompt) ? { readsWorkingTree: true } : {}),
      });
    } catch (error) {
      claudeBackendLog.warn("could not resolve review context", { error: error instanceof Error ? error.message : String(error) });
    }
    const model = params.model ?? session.thread.model;
    const reviewer: NonNullable<AppServerThreadReviewEntry["reviewer"]> = {
      backend: "claude",
      ...(model ? { model } : {}),
      // The review's own effort level, which can differ from the thread's.
      ...(report.level ? { reasoningEffort: report.level } : {}),
    };
    const entry: AppServerThreadReviewEntry = {
      type: "review", id: params.toolUseId, createdAt: Date.now(),
      review: formatReviewOutputText(output), output, reviewer,
      ...(context ? { context } : {}),
      turn: { id: turnId },
    };
    turn.entries.set(entry.id, entry);
    await this.appendTurnEntries(threadId, turn, [entry]);
    await this.emit({ method: "item/completed", params: { threadId, turnId, item: {
      id: entry.id, type: "exitedReviewMode", review: entry.review, createdAt: entry.createdAt,
      data: { reviewOutput: output, reviewer, ...(context ? { context } : {}) },
    } } });
    // A first report that already says what was fixed records both at once.
    if (isClaudeOutcomeReport(report)) {
      await this.emit({ method: "thread/review/outcomesReported", params: {
        threadId, turnId, reviewId: entry.id,
        outcomes: report.findings.flatMap((finding, index) => finding.outcome ? [{ index, outcome: finding.outcome }] : []),
      } });
    }
  }

  /** `keepTasks: false` ends the query even when tasks run, as quitting does. */
  /**
   * What rewinding to before a prompt would restore, without changing
   * anything. The file dry run needs a query: Claude's checkpoints belong to
   * its session, not to this process.
   */
  async previewRewind(threadId: string, target: ThreadRewindTarget): Promise<
    Pick<PreviewThreadRewindResponse, "files" | "filesUnavailableReason" | "unavailableReason">
  > {
    let session: ClaudeSession | undefined;
    let point: ClaudeRewindPoint;
    try {
      this.assertRewindable(threadId);
      session = await this.store.read(threadId);
      point = await this.rewindPoint(session, target);
    } catch (error) {
      if (
        error instanceof ClaudeRewindSessionGoneError
        && shouldAutoArchiveGoneClaudeSession({
          source: "rewind",
          sdkSessionId: error.sdkSessionId,
          ephemeral: session?.ephemeral,
          alreadyArchived: session?.thread.archivedAt !== undefined,
        })
      ) {
        await this.notifyOwnSessionGone({
          threadId,
          sdkSessionId: error.sdkSessionId,
          source: "rewind",
        });
      }
      return { unavailableReason: error instanceof Error ? error.message : String(error) };
    }
    try {
      // An idle session kept for a task's follow-up already runs Claude.
      const live = this.sessions.get(threadId);
      const dryRun = (control: Query) => claudeWithin(
        control.rewindFiles(point.promptUuid, { dryRun: true }),
        this.options.rewindPreviewTimeoutMs ?? CLAUDE_REWIND_PREVIEW_TIMEOUT_MS,
        "Claude did not answer which files it can restore.",
      );
      const result = live?.query && !live.closing
        ? await dryRun(live.query)
        : await this.withRewindQuery(session, dryRun);
      if (!result.canRewind) return { filesUnavailableReason: claudeFilesUnavailableReason(result.error) };
      return { files: { paths: result.filesChanged ?? [], insertions: result.insertions ?? 0, deletions: result.deletions ?? 0 } };
    } catch (error) {
      claudeBackendLog.warn("Could not preview a Claude file rewind", { threadId, error });
      return { filesUnavailableReason: claudeFilesUnavailableReason(error instanceof Error ? error.message : undefined) };
    }
  }

  /**
   * Rewind the thread to before a prompt: that prompt's turn and every later
   * one leave the conversation, and with files, Claude restores what its
   * edit tools changed since. Claude keeps the removed turns in its session
   * file as another branch; the record names where it ends, so the rewind
   * can be undone until the next turn starts.
   */
  async rewindThread(params: {
    threadId: string; target: ThreadRewindTarget; mode: ThreadRewindMode; rewindId?: string;
  }): Promise<{
    promptText?: string; restoredFileCount?: number; undoable: boolean; updatedAt: number;
  }> {
    const { threadId, target, rewindId } = params;
    this.assertRewindable(threadId);
    this.rewinding.add(threadId);
    let goneSession: ClaudeOwnSessionGoneEvent | undefined;
    try {
      const session = await this.store.read(threadId);
      let point: ClaudeRewindPoint;
      try {
        point = await this.rewindPoint(session, target);
      } catch (error) {
        if (
          error instanceof ClaudeRewindSessionGoneError
          && shouldAutoArchiveGoneClaudeSession({
            source: "rewind",
            sdkSessionId: error.sdkSessionId,
            ephemeral: session.ephemeral,
            alreadyArchived: session.thread.archivedAt !== undefined,
          })
        ) {
          goneSession = {
            threadId,
            sdkSessionId: error.sdkSessionId,
            source: "rewind",
          };
        }
        throw error;
      }
      // An idle session stays up a moment for a task's follow-up. Close it,
      // once the rewind is known to go ahead, so the next turn resumes at
      // the rewind point.
      const live = this.sessions.get(threadId);
      if (live) await this.closeSession(live);
      const promptEntry = (await this.store.entries(threadId)).find((entry) => entry.id === target.messageId);
      let restoredFiles: string[] | undefined;
      let fileBackup = false;
      if (params.mode === "conversation-and-files") {
        // Files first: a refusal leaves the conversation as it was.
        const backup = rewindId ? this.store.rewindBackupDirectory(threadId, rewindId) : undefined;
        let result: Awaited<ReturnType<Query["rewindFiles"]>>;
        try {
          result = await this.withRewindQuery(session, async (control) => {
            // Keep what the rewind is about to overwrite, so it can be undone.
            if (backup) {
              const dryRun = await control.rewindFiles(point.promptUuid, { dryRun: true });
              fileBackup = dryRun.canRewind
                && await backUpRewindFiles(backup, (dryRun.filesChanged ?? []).map((file) => path.resolve(session.cwd, file)));
            }
            return await control.rewindFiles(point.promptUuid);
          });
          if (!result.canRewind) throw new Error(claudeFilesUnavailableReason(result.error));
        } catch (error) {
          if (backup) await rm(backup, { recursive: true, force: true });
          throw error;
        }
        restoredFiles = result.filesChanged ?? [];
        if (backup && fileBackup) {
          fileBackup = await recordRewoundFiles(backup, restoredFiles.map((file) => path.resolve(session.cwd, file)))
            .catch(() => false);
          if (!fileBackup) await rm(backup, { recursive: true, force: true });
        }
      }
      return await this.store.withMetadataMutation(threadId, async () => {
        const current = await this.store.read(threadId);
        const fromSdkSessionId = current.sdkSessionId!;
        const before = {
          ...(current.resumeSessionAt ? { resumeSessionAt: current.resumeSessionAt } : {}),
          ...(current.modelUsage ? { modelUsage: current.modelUsage } : {}),
          ...(current.contextWindow ? { contextWindow: current.contextWindow } : {}),
        };
        const undoable = Boolean(rewindId) && (params.mode === "conversation" || fileBackup);
        if (point.keptUuid) {
          current.resumeSessionAt = point.keptUuid;
        } else {
          // Nothing before the first prompt to resume at: the next turn starts
          // a new session, and the old one keeps the removed turns.
          delete current.sdkSessionId;
          delete current.resumeSessionAt;
        }
        // Billing starts over on the kept branch. Keep the last measured
        // occupancy until Claude can measure the resumed context.
        delete current.modelUsage;
        current.thread.updatedAt = Date.now();
        const truncationId = await this.store.truncate(threadId, target.messageId);
        current.rewinds = [...current.rewinds ?? [], {
          ...(rewindId ? { id: rewindId } : {}),
          at: current.thread.updatedAt, beforeTurnId: target.turnId ?? point.promptUuid, sdkSessionId: fromSdkSessionId,
          ...(point.leafUuid ? { removedLeafUuid: point.leafUuid } : {}),
          ...(restoredFiles ? { restoredFiles } : {}),
          ...(undoable ? {
            truncationId,
            after: {
              ...(current.sdkSessionId ? { sdkSessionId: current.sdkSessionId } : {}),
              ...(current.resumeSessionAt ? { resumeSessionAt: current.resumeSessionAt } : {}),
            },
            before,
            ...(fileBackup ? { fileBackup: true } : {}),
          } : {}),
        }];
        await this.store.save(current);
        return {
          ...(promptEntry?.type === "message" ? { promptText: promptEntry.text } : {}),
          ...(restoredFiles ? { restoredFileCount: restoredFiles.length } : {}),
          undoable,
          updatedAt: current.thread.updatedAt,
        };
      });
    } finally {
      this.rewinding.delete(threadId);
      if (goneSession) await this.notifyOwnSessionGone(goneSession);
    }
  }

  /**
   * Undo the thread's latest rewind: the conversation resumes on the branch
   * Claude kept, the removed entries return, and the restored files go back
   * to what they were. Claude continues the kept branch only until a new
   * turn starts on the rewound one.
   */
  async undoRewind(params: { threadId: string; rewindId: string }): Promise<{ updatedAt: number }> {
    const { threadId, rewindId } = params;
    this.assertRewindable(threadId);
    this.rewinding.add(threadId);
    try {
      const session = await this.store.read(threadId);
      const record = session.rewinds?.filter((rewind) => rewind.undoneAt === undefined).at(-1);
      const unavailable = "This rewind can no longer be undone.";
      if (!record || record.id !== rewindId || !record.after || !record.truncationId) {
        throw new Error(unavailable);
      }
      const { truncationId } = record;
      if (
        session.sdkSessionId !== record.after.sdkSessionId
        || session.resumeSessionAt !== record.after.resumeSessionAt
        || !await this.store.canUndoTruncation(threadId, truncationId)
      ) {
        throw new Error(`${unavailable} Claude has continued the conversation since.`);
      }
      const live = this.sessions.get(threadId);
      if (live) await this.closeSession(live);
      const backup = this.store.rewindBackupDirectory(threadId, rewindId);
      if (record.fileBackup) await restoreRewindFiles(backup);
      const result = await this.store.withMetadataMutation(threadId, async () => {
        await this.store.undoTruncation(threadId, truncationId);
        const current = await this.store.read(threadId);
        current.sdkSessionId = record.sdkSessionId;
        // Resume at the removed branch's end, the conversation as it was.
        if (record.removedLeafUuid) current.resumeSessionAt = record.removedLeafUuid;
        else delete current.resumeSessionAt;
        if (record.before?.modelUsage) current.modelUsage = record.before.modelUsage;
        if (record.before?.contextWindow) current.contextWindow = record.before.contextWindow;
        current.thread.updatedAt = Date.now();
        current.rewinds = current.rewinds?.map((rewind) =>
          rewind.id === rewindId ? { ...rewind, undoneAt: current.thread.updatedAt } : rewind);
        await this.store.save(current);
        return { updatedAt: current.thread.updatedAt };
      });
      await rm(backup, { recursive: true, force: true });
      return result;
    } finally {
      this.rewinding.delete(threadId);
    }
  }

  private assertRewindable(threadId: string): void {
    if (this.rewinding.has(threadId)) throw new Error("Claude is already rewinding this thread.");
    const live = this.sessions.get(threadId);
    if (live?.turn || this.continuing.has(threadId) || (!live && this.starting.has(threadId))) {
      throw new Error("Wait for the active Claude turn to finish before rewinding.");
    }
    if (live && this.hasRunningTasks(live)) throw new Error("Stop Claude's background tasks before rewinding.");
  }

  /**
   * Where Claude's conversation holds the prompt. A prompt's SDK UUID is its
   * turn id (`user:<turnId>`); a prompt sent before PwrAgent supplied one, or
   * one Claude compacted away, is not in the conversation it would resume.
   */
  private async rewindPoint(session: ClaudeSession, target: ThreadRewindTarget): Promise<ClaudeRewindPoint> {
    if (!session.sdkSessionId) throw new Error("Claude has no conversation to rewind yet.");
    const sdkSessionId = session.sdkSessionId;
    return await this.withSessionReader(session.cwd, async (reader) => await this.findRewindPoint(session, sdkSessionId, target, reader));
  }

  /**
   * Run SDK session reads where Claude's environment applies. The SDK's reads
   * see this process's account, not the one turns launch with, and another
   * account's store would read as a missing prompt or a deleted session.
   */
  private async withSessionReader<T>(cwd: string, work: (reader: ClaudeSessionReads) => Promise<T>): Promise<T> {
    const env = claudeSessionReadEnv(await this.launchEnvironment(), cwd);
    const { getSessionMessages, getSessionInfo, getSubagentMessages } = this.options;
    const readsHere = claudeSessionReadsSee(env);
    // Injected readers need no SDK, so a fully injected reader never loads it.
    const sdk = readsHere && !(getSessionMessages && getSessionInfo && getSubagentMessages)
      ? await loadClaudeAgentSdk()
      : undefined;
    const reader: ClaudeSessionReader = readsHere
      ? {
        getSessionMessages: getSessionMessages ?? sdk!.getSessionMessages,
        getSessionInfo: getSessionInfo ?? sdk!.getSessionInfo,
        getSubagentMessages: getSubagentMessages ?? sdk!.getSubagentMessages,
        close: () => {},
      }
      : this.openSessionReader(env);
    try {
      return await work(reader);
    } finally {
      reader.close();
    }
  }

  /** Share concurrent selections, never a settled result. Claude can remove
   * its session between visits without changing PwrAgent's metadata. */
  async isResumeSessionMissing(threadId: string): Promise<boolean> {
    const pending = this.resumeChecks.get(threadId);
    if (pending) return await pending;
    const check = this.checkResumeSession(threadId);
    this.resumeChecks.set(threadId, check);
    try {
      return await check;
    } finally {
      this.resumeChecks.delete(threadId);
    }
  }

  private async checkResumeSession(threadId: string): Promise<boolean> {
    while (!this.closing && !this.sessions.has(threadId)) {
      // A recovery may still fail to save. Only the committed metadata
      // tells a returning viewer whether the old session is still needed.
      const recovery = this.recovering.get(threadId);
      if (recovery) {
        await recovery;
        continue;
      }
      const session = await this.store.read(threadId);
      const target = session.sdkSessionId ?? session.forkFromSdkSessionId;
      if (session.ephemeral || !target || this.sessions.has(threadId) || this.closing) return false;
      if (this.recovering.has(threadId)) continue;
      const revision = this.options.providerEnvRevision?.();
      // A fork's source was written in its own thread's folder, not this one.
      const dir = session.sdkSessionId ? session.sdkSessionDir ?? session.cwd : undefined;
      const gone = await this.withSessionReader(session.cwd, (reader) => claudeSessionGone(target, reader, dir));
      if (this.recovering.has(threadId) || revision !== this.options.providerEnvRevision?.()) continue;
      if (!gone || this.sessions.has(threadId) || this.closing) return false;
      const current = await this.store.read(threadId);
      if (this.recovering.has(threadId) || current.cwd !== session.cwd
        || (current.sdkSessionId ?? current.forkFromSdkSessionId) !== target) continue;
      return !this.sessions.has(threadId) && !this.closing;
    }
    return false;
  }

  /**
   * Continue a thread whose Claude session Claude Code deleted. The gone
   * session is forgotten and the next one opens with the thread's own record
   * of the conversation. Refused while Claude still has the session, so a
   * live conversation is never dropped.
   */
  async continueInNewSession(threadId: string): Promise<{ threadId: string }> {
    const busyOther = () => this.sessions.has(threadId) || this.starting.has(threadId) || this.continuing.has(threadId)
      || this.rewinding.has(threadId) || this.rewindQueries.has(threadId);
    if (busyOther() || this.recovering.has(threadId)) {
      throw new ClaudeTurnActiveError("Wait for Claude to finish with this thread first.");
    }
    const settled = claudeDeferred();
    this.recovering.set(threadId, settled.promise);
    try {
      const session = await this.store.read(threadId);
      if (session.ephemeral) throw new Error("This thread has no Claude session to replace.");
      const previous = session.sdkSessionId ?? session.forkFromSdkSessionId;
      if (!previous) throw new Error("This thread has no Claude session to replace.");
      const revision = this.options.providerEnvRevision?.();
      if (!await this.withSessionReader(session.cwd, (reader) => claudeSessionGone(previous, reader))) {
        throw new Error(CLAUDE_SESSION_STILL_PRESENT_MESSAGE);
      }
      await this.store.withMetadataMutation(threadId, async () => {
        if (busyOther()) throw new ClaudeTurnActiveError("Wait for Claude to finish with this thread first.");
        const current = await this.store.read(threadId);
        if (current.cwd !== session.cwd || revision !== this.options.providerEnvRevision?.()
          || (current.sdkSessionId ?? current.forkFromSdkSessionId) !== previous) {
          throw new Error("This thread's Claude session changed. Send your message again.");
        }
        current.sessionRestarts = [...current.sessionRestarts ?? [], { at: Date.now(), previousSdkSessionId: previous }];
        current.primerPending = true;
        delete current.sdkSessionId;
        delete current.forkFromSdkSessionId;
        delete current.resumeSessionAt;
        delete current.sdkSessionDir;
        await this.store.save(current);
      });
      claudeBackendLog.info("Claude thread continues in a new session", { threadId, previousSdkSessionId: previous });
      return { threadId };
    } finally {
      this.recovering.delete(threadId);
      settled.resolve();
    }
  }

  private openSessionReader(env: NodeJS.ProcessEnv): ClaudeSessionReader {
    if (!this.options.openSessionReader) {
      throw new Error("Claude's conversation could not be read: it is under another CLAUDE_CONFIG_DIR.");
    }
    return this.options.openSessionReader(env);
  }

  private async findRewindPoint(
    session: ClaudeSession, sdkSessionId: string, target: ThreadRewindTarget, reader: ClaudeSessionReads,
  ): Promise<ClaudeRewindPoint> {
    const promptUuid = target.messageId.startsWith("user:") ? target.messageId.slice("user:".length) : undefined;
    const local = await reader.getSessionMessages(sdkSessionId, { dir: session.sdkSessionDir ?? session.cwd });
    // An undone rewind can return to a session written before an earlier
    // move, so search every project folder when the expected one lacks it.
    const messages = (local.length > 0 ? local : await reader.getSessionMessages(sdkSessionId))
      .filter((message) => message.parent_tool_use_id === null);
    const index = promptUuid ? messages.findIndex((message) => message.uuid === promptUuid && message.type === "user") : -1;
    // A pending rewind already dropped the entries after its point.
    const resumeIndex = session.resumeSessionAt
      ? messages.findIndex((message) => message.uuid === session.resumeSessionAt)
      : messages.length;
    if (!promptUuid || index < 0 || (resumeIndex >= 0 && index > resumeIndex)) {
      // A deleted session reads as empty. Search every project folder before
      // saying so, since an empty read alone also fits an unreadable file.
      if (messages.length === 0 && await claudeSessionGone(sdkSessionId, reader)) {
        throw new ClaudeRewindSessionGoneError(sdkSessionId);
      }
      throw new Error("Claude's conversation does not have this prompt, so it cannot rewind to before it. "
        + "Prompts sent before rewind support, or before Claude compacted the conversation, cannot be rewound."
        + (session.sessionRestarts?.length ? " Neither can prompts from before the thread continued in a new Claude session." : ""));
    }
    return {
      promptUuid,
      keptUuid: messages[index - 1]?.uuid,
      // A pending rewind already ends the conversation at its point.
      leafUuid: session.resumeSessionAt ?? messages.at(-1)?.uuid,
    };
  }

  /**
   * Run control requests against the thread's Claude session. No prompt is
   * sent, so the query writes nothing to the conversation.
   */
  private async withRewindQuery<T>(session: ClaudeSession, run: (control: Query) => Promise<T>): Promise<T> {
    if (!session.sdkSessionId) throw new Error("Claude has no conversation to rewind yet.");
    const threadId = session.thread.id;
    // One control query per thread at a time, and a turn waits for it.
    for (let running = this.rewindQueries.get(threadId); running; running = this.rewindQueries.get(threadId)) {
      await running;
    }
    const closed = claudeDeferred();
    this.rewindQueries.set(threadId, closed.promise);
    try {
      // A turn that started before this query claimed the thread has its own
      // process on the session.
      if (this.sessions.has(threadId) || this.starting.has(threadId) || this.continuing.has(threadId)) {
        throw new Error("Wait for the active Claude turn to finish before rewinding.");
      }
      return await this.runRewindQuery(session, run);
    } finally {
      if (this.rewindQueries.get(threadId) === closed.promise) this.rewindQueries.delete(threadId);
      closed.resolve();
    }
  }

  /** Summarize bounded command evidence through the owning Claude installation. */
  async summarizeCapture(params: ClaudeExcerptRequest, cwd: string) {
    const { executable } = await this.requireInstallation();
    const startQuery = this.options.query ?? (await loadClaudeAgentSdk()).query;
    // A helper model chosen from the picker may carry PwrAgent's `[200k]`.
    const resolution = this.resolveWireModel(params.model);
    const env = await this.launchEnvironment({ contextWindow: resolution.contextWindow });
    this.options.assertOwnerAdmission?.();
    return await runClaudeExcerptQuery(
      startQuery, { ...params, model: resolution.wireModel }, claudeHarnessOptions(executable, env), cwd,
    );
  }

  private async runRewindQuery<T>(session: ClaudeSession, run: (control: Query) => Promise<T>): Promise<T> {
    const { executable } = await this.requireInstallation();
    const startQuery = this.options.query ?? (await loadClaudeAgentSdk()).query;
    const env = await this.launchEnvironment();
    const input = new ClaudeInputStream();
    this.options.assertOwnerAdmission?.();
    const control = startQuery({
      prompt: input,
      options: {
        ...claudeHarnessOptions(executable, env),
        cwd: session.cwd,
        resume: session.sdkSessionId!,
        enableFileCheckpointing: true,
        abortController: new AbortController(),
      },
    });
    try {
      return await run(control);
    } finally {
      input.close();
      control.close();
    }
  }

  async interruptTurn(params: { threadId: string; turnId: string }, options: { keepTasks?: boolean } = {}): Promise<typeof params> {
    const live = this.sessions.get(params.threadId);
    const turn = live?.turn;
    if (turn && turn.turnId !== params.turnId) throw new Error("The active Claude turn has changed.");
    if (!live || !turn) return params;
    // Without tasks to keep, ending the query is the surest stop.
    if (options.keepTasks === false || !await this.interruptKeepingTasks(live, turn)) await this.closeSession(live);
    return params;
  }

  /**
   * Stop the turn but keep the process, and the background tasks and
   * scheduled wakes it runs. Returns false when only ending the query can
   * stop the turn.
   */
  private async interruptKeepingTasks(live: LiveSession, turn: RunningTurn): Promise<boolean> {
    // A CLI that cannot drop queued messages would run the steers being stopped.
    if (!live.query || live.closing || !this.processHoldsWork(live)
      || !live.capabilities?.includes(CLAUDE_INTERRUPT_CANCEL_QUEUED)) return false;
    turn.interrupted = true;
    let cancelledPrompt = false;
    try {
      const receipt = await (live.query as ClaudeInterruptQuery).interrupt({ cancelQueued: true });
      for (const uuid of receipt?.cancelled ?? []) cancelledPrompt = turn.pendingSteers.delete(uuid) || cancelledPrompt;
    } catch (error) {
      claudeBackendLog.warn("Claude rejected an interrupt; ending its session", {
        threadId: live.session.thread.id, error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    // Claude had not started on the turn's input, so no result will answer.
    if (cancelledPrompt && turn.pendingSteers.size === 0 && live.sessionState === "idle" && live.turn === turn) {
      turn.abandoned = true;
      live.wake.wake();
      await turn.ended.promise;
      return true;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const answered = await Promise.race([
      turn.ended.promise.then(() => true),
      new Promise<boolean>((resolve) => {
        timer = this.scheduleTimer(() => resolve(false), this.options.interruptGraceMs ?? CLAUDE_INTERRUPT_GRACE_MS);
        timer.unref?.();
      }),
    ]);
    if (timer) this.clearTimer(timer);
    if (!answered && live.turn === turn) {
      turn.abandoned = true;
      live.wake.wake();
    }
    await turn.ended.promise;
    return true;
  }

  /** Close the query, and with it the CLI process and every task it runs. */
  private async closeSession(live: LiveSession): Promise<void> {
    if (live.turn) live.turn.ending = true;
    live.input.close();
    live.controller.abort();
    live.query?.close();
    await live.done;
  }

  async steerTurn(params: {
    threadId: string; expectedTurnId: string; input: AppServerTurnInputItem[]; delivery?: SteerTurnDelivery;
    messageOrigin?: AppServerThreadMessageOrigin;
    rejectIfCompacting?: boolean;
  }): Promise<{
    threadId: string; turnId: string; messageId: string;
  }> {
    const live = this.sessions.get(params.threadId);
    const turn = live?.turn;
    if (!live || !turn) throw new Error("Claude has no active turn. Queue the message instead.");
    const assertActive = () => {
      if (this.sessions.get(params.threadId) !== live || live.turn !== turn || turn.ending
        || turn.interrupted || turn.abandoned
        || live.closing || live.controller.signal.aborted) {
        throw new Error("Claude has no active turn. Queue the message instead.");
      }
      if (turn.turnId !== params.expectedTurnId) throw new Error("Claude expected active turn id has changed.");
      if (params.rejectIfCompacting && (turn.isCompactCommand || turn.sdkCompacting)) {
        throw new CompactTurnSteerDeferred("The Claude turn is compacting and cannot accept steering");
      }
      // Before the query launches, the input stream buffers the steer; the
      // prompt generator sends it right after the first prompt.
    };
    assertActive();
    const content = await claudeInput(this.claudePrompt(live.session.cwd, params.input));
    const uuid = randomUUID();
    const messageId = `user:${uuid}`;
    const operation = live.inputWrites.then(async () => {
      assertActive();
      // Native result receipts retain at most 64 consumed UUIDs, including
      // the original prompt. Never accept more than we can acknowledge.
      if (turn.pendingSteers.size >= 63) throw new Error("Claude has too many pending steer messages. Queue this message instead.");
      const parts = claudeUserMessageParts(params.input);
      const entry: AppServerThreadMessageEntry = {
        type: "message", id: messageId, role: "user", parts,
        text: parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n"),
        createdAt: Date.now(), turn: { id: turn.turnId, status: "in_progress" },
      };
      // Hand the message to Claude before any await: the turn can end while
      // history is written, and a rejected steer must leave no transcript row.
      turn.entries.set(messageId, entry);
      turn.pendingSteers.add(uuid);
      // "next" joins the running turn at its next boundary. "now" aborts the
      // in-flight response: Claude ends it with a success result whose
      // terminal_reason is "aborted_streaming" (or "aborted_tools", when a
      // running tool finishes first and the next model call is skipped). That
      // result acknowledges only the earlier input, so pendingSteers keeps the
      // turn open until the result that answers this message. Measured on CLI
      // 0.3.301; a running tool is not killed.
      live.input.push({ type: "user", uuid, priority: params.delivery === "now" ? "now" : "next", parent_tool_use_id: null,
        message: { role: "user", content } });
      // The message is already sent; turn completion persists every entry,
      // so an early-write failure must not report the steer as rejected.
      await this.appendTurnEntries(params.threadId, turn, [entry]).catch(() => {});
      await this.emit({ method: "item/completed", params: {
        threadId: params.threadId, turnId: turn.turnId,
        item: {
          id: messageId, type: "userMessage", text: entry.text, content: parts,
          ...(params.messageOrigin ? { origin: transcriptMessageOrigin(params.messageOrigin) } : {}),
        },
      } });
    });
    live.inputWrites = operation.catch(() => {});
    await operation;
    return { threadId: params.threadId, turnId: turn.turnId, messageId };
  }

  private async settleInputWrites(live: LiveSession): Promise<void> {
    let writes: Promise<void>;
    do {
      writes = live.inputWrites;
      await writes;
    } while (writes !== live.inputWrites);
  }

  private scheduleTimer(callback: () => void, ms: number): ReturnType<typeof setTimeout> {
    return (this.options.setTimeout ?? setTimeout)(callback, ms);
  }

  private clearTimer(timer: ReturnType<typeof setTimeout>): void {
    (this.options.clearTimeout ?? clearTimeout)(timer);
  }

  close(): Promise<void> {
    this.closeOperation ??= this.closeResources();
    return this.closeOperation;
  }

  private async closeResources(): Promise<void> {
    this.closing = true;
    this.signInController?.abort();
    this.gatewaySignIn?.cancel();
    this.discoveryController.abort();
    this.unsubscribePlanLimits();
    if (this.ownsPlanLimits) this.planLimits.close();
    for (const controller of this.starting.values()) controller.abort();
    // A start may still be reading session metadata before it appears in
    // sessions. Close both groups before callers can remove the store root.
    await Promise.all([
      // Discovery has no live session entry. Drain its CLI work too, without
      // joining notification delivery that can itself request backend close.
      Promise.allSettled([...this.discoveryOperations]),
      Promise.allSettled([...this.resumeChecks.values()]),
      Promise.allSettled([...this.turnStarts]),
      Promise.all([...this.sessions.values()].map((live) => this.closeSession(live))),
    ]);
    // A session already gone from `sessions` may still be reporting its last
    // turn, and that report's listeners read the store and the workspace.
    await Promise.allSettled([...this.sessionRuns]);
    const unsaved = await this.store.saveAllUnsaved();
    if (unsaved.length > 0) claudeBackendLog.warn("Closing with Claude history that could not be saved", { threadIds: unsaved });
    await this.rateLimitWrites;
  }
}

type ClaudeRewindPoint = {
  /** The prompt's SDK UUID: its checkpoint, and the first entry removed. */
  promptUuid: string;
  /** The entry just before the prompt, where the next query resumes. */
  keptUuid?: string;
  /** The conversation's last entry: the end of the branch the rewind removes. */
  leafUuid?: string;
};

/** Settles with `promise`, or rejects with `message` after `ms`. */
async function claudeWithin<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Claude's dry run says why, or the prompt predates file checkpointing. */
function claudeFilesUnavailableReason(detail: string | undefined): string {
  return detail?.trim()
    || "Claude has no file checkpoint for this prompt. Prompts sent before PwrAgent enabled checkpoints cannot restore files.";
}

/** The item event for a Claude tool row. */
export function claudeActivityItem(
  entry: AppServerThreadActivityEntry,
  output?: string,
  images: AppServerThreadImagePart[] = entry.details.flatMap((detail) => detail.images ?? []),
) {
  const detail = entry.details[0];
  const command = claudeShellCommand(detail);
  if (command !== undefined) {
    return {
      id: entry.id, status: entry.status, type: "commandExecution", command,
      ...(output !== undefined ? { aggregatedOutput: output } : {}),
      ...(images.length ? { images } : {}),
    };
  }
  const contentItems = [
    ...(output !== undefined && (output || !images.length) ? [{ type: "inputText", text: output }] : []),
    ...images.map((image) => ({
      type: "inputImage",
      imageUrl: image.url,
      ...(image.alt ? { alt: image.alt } : {}),
    })),
  ];
  const tool = detail?.command?.source === "tool" ? detail.command.rawCommand : undefined;
  const args = detail ? claudeToolCallArguments(detail) : undefined;
  return {
    id: entry.id, status: entry.status, type: "dynamicToolCall", toolName: tool ?? entry.summary,
    ...(detail?.kind === "read" && detail.path
      ? { commandAction: "read" as const, arguments: { file_path: detail.path } }
      : args ? { arguments: args } : {}),
    ...(detail?.url ? { artifactUrl: detail.url } : {}),
    ...(detail?.artifact ? { artifact: detail.artifact } : {}),
    ...(detail?.outputFiles ? { outputFiles: detail.outputFiles } : {}),
    ...(contentItems.length ? { contentItems } : {}),
  };
}

/** Whether a tool result is the placeholder of a task launched in the background. */
function claudeBackgroundLaunch(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const value = result as { backgroundTaskId?: unknown; status?: unknown };
  return typeof value.backgroundTaskId === "string" || value.status === "async_launched";
}

const CLAUDE_TURN_EXPLICIT_PROFILE_KEYS = new Set([
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_PROFILE",
]);

/**
 * Add the operator's Settings environment rows. Claude Code removes the
 * credentials it recognizes from its commands' environment; the turn's
 * `CLAUDE_ENV_FILE` unsets the other vault rows.
 */
function applySettingsEnvOverlay(env: NodeJS.ProcessEnv, overlay: ResolvedProviderEnvOverlay | undefined): NodeJS.ProcessEnv {
  if (!overlay) return env;
  const applied = overlay.applyTo(env);
  return overlay.hasSecrets ? { ...applied, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" } : applied;
}

/**
 * Filter caller-supplied or persisted `shellEnvironment` before spreading into
 * the Claude SDK process environment. Drops blocked loader/shell/dev-runner/
 * secret/harness keys while preserving explicit non-secret profile selectors
 * (`CLAUDE_CONFIG_DIR`, `ANTHROPIC_PROFILE`) inspected for `usesProviderAuth`.
 */
function filterClaudeTurnShellEnvironment(
  shellEnvironment: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!shellEnvironment) {
    return undefined;
  }
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(shellEnvironment)) {
    if (typeof value !== "string" || value.includes("\0")) {
      continue;
    }
    const upperKey = key.toUpperCase();
    if (
      isBlockedCapturedShellEnvironmentKey(key)
      && !CLAUDE_TURN_EXPLICIT_PROFILE_KEYS.has(upperKey)
    ) {
      continue;
    }
    filtered[key] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

/** Transcript parts for the operator's message; exported for its property test. */
export function claudeUserMessageParts(input: AppServerTurnInputItem[]): AppServerThreadMessagePart[] {
  return input.flatMap((item): AppServerThreadMessagePart[] => {
    if (item.type === "text") return [{ type: "text", text: item.text }];
    if (item.type === "image") return [{ type: "image", url: item.url, alt: item.name }];
    if (item.type === "localImage") return [{
      type: "image",
      url: toTranscriptImageProtocolUrl(pathToFileURL(item.path).toString()),
      alt: item.name ?? path.basename(item.path),
    }];
    if (item.type === "localFile") return [{
      type: "file", name: item.name ?? path.basename(item.path),
      mimeType: item.mimeType, sizeBytes: item.sizeBytes, path: item.path,
    }];
    return [];
  });
}

const LOCAL_IMAGE_TYPES: Record<string, string> = {
  ".png": "png", ".jpg": "jpeg", ".jpeg": "jpeg", ".gif": "gif", ".webp": "webp",
};

async function claudeInput(input: AppServerTurnInputItem[]): Promise<SDKUserMessage["message"]["content"]> {
  const content: Exclude<SDKUserMessage["message"]["content"], string> = [];
  for (const item of input) {
    if (item.type === "text") content.push({ type: "text", text: item.text });
    else if (item.type === "localFile") content.push({ type: "text", text: `Attached file: ${item.path}${item.textPreview ? `\n${item.textPreview}` : ""}` });
    else if (item.type === "image" || item.type === "localImage") {
      // The API rejects a media type that does not match the bytes, so an
      // unknown extension must fail here rather than be labelled PNG.
      const localType = item.type === "localImage" ? LOCAL_IMAGE_TYPES[path.extname(item.path).toLowerCase()] : undefined;
      if (item.type === "localImage" && !localType) throw new Error("Claude image input must be a PNG, JPEG, GIF, or WebP attachment.");
      const url = item.type === "image" ? item.url : `data:image/${localType};base64,${(await readFile(item.path)).toString("base64")}`;
      const match = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/.exec(url);
      if (!match) throw new Error("Claude image input must be a PNG, JPEG, GIF, or WebP attachment.");
      content.push({ type: "image", source: { type: "base64", media_type: match[1] as "image/png", data: match[2] } });
    } else {
      throw new Error(`Claude does not support ${item.type} input.`);
    }
  }
  return content;
}
