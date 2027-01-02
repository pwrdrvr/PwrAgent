import { antigravityScheduleLabel } from "./antigravity-schedules";
import { threadTurnError, turnFailureEntry } from "@pwragent/shared/turn-error";
import { isGrokWakeFailure, isGrokWakePrompt } from "./grok-native-turn.js";
import { createHash } from "node:crypto";
import type { AcpSessionNormalizer } from "@pwrdrvr/agent-acp";
import {
  type AppServerThreadActivityEntry,
  type AppServerThreadCommandDetail,
  type AppServerThreadEntry,
  type AppServerThreadImagePart,
  type AppServerThreadMessage,
  type AppServerThreadMessageEntry,
  type AppServerThreadMessagePart,
  type AppServerThreadPlanEntry,
  type AppServerThreadReasoningEntry,
  type AppServerThreadReplay,
  type AppServerThreadStatus,
  type AppServerThreadTurnStatus,
  type AppServerTranscriptPhase,
} from "@pwragent/shared/contracts/normalized-app-server";
import { buildPendingTurnId } from "@pwragent/shared/turn-placeholder";
import {
  commandTitleMatchesInvocation,
  formatCommandLabel,
  formatWebSearchLabel,
} from "@pwragent/shared/command-action-labels";
import { stripAgentMemoryChunk } from "@pwragent/shared/contracts/agent-memory";
import {
  assertNever,
  parseTranscriptImageUrl,
} from "@pwragent/shared/transcript-image-sources";
import { ACP_SYNTHETIC_ARCHIVE_POSITIONS, ACP_WORKSPACE_HISTORY_URI, mergeAcpSyntheticHistory } from "./acp-workspace-history.js";
import {
  MANAGED_REVIEW_CONTEXT_CLOSE_MARKER,
  MANAGED_REVIEW_CONTEXT_OPEN_MARKER,
  stripManagedReviewContextBlock,
} from "../../shared/review-command.js";
import { stripAcpAgentInstructionChunk } from "../../shared/agent-instruction-delivery.js";
import {
  type AcpProviderTool,
  isGenericShellToolTitle,
  readAcpCodeSearch,
  readAcpMcpToolLabel,
  readAcpMcpToolName,
  readAcpProviderTool,
  readAcpToolCommand,
  readAcpToolContentCommand,
  readAcpToolDescription,
  readAcpToolInvocation,
  readAcpWebFetchUrl,
  readAcpWebSearch,
  readFirstLocationPath,
  unwrapAutomaticAcpCommand,
  unwrapAutomaticAcpTitle,
} from "./acp-command-extraction.js";
import { acpDiffContentIsWholeFile } from "./acp-file-diff-window.js";
import {
  readAcpFileEdit,
  type ReadAcpFileEditOptions,
} from "./acp-file-edit.js";
import {
  type AcpFileRead,
  fileBaseName,
  readAcpFileRead,
} from "./acp-file-read.js";
import { sanitizeAcpToolOutput } from "./acp-tool-output.js";
import { extractAcpContentImageParts, extractAcpToolImageParts } from "./acp-tool-images.js";
import {
  ACP_CHILD_CONVERSATION_ID,
  formatAcpInvokeSubAgentLabel,
  readAcpInvokeSubAgentDetails,
  type AcpInvokeSubAgentDetails,
} from "./acp-subagents.js";
import { reduceNormalizedThread } from "./normalized-thread-reducer.js";
import { normalizedThreadToReplay, normalizedToolCallToReplayDetail } from "./normalized-thread-to-replay.js";
import {
  parseAcpCompactionUpdate,
  parseAcpNoticeUpdate,
  parseAcpUsageUpdateCost,
  parseAcpV2PlanUpdate,
  parseAcpV2StateUpdate,
  parseAcpV2TerminalUpdate,
  parseAcpV2ToolCallContentChunk,
} from "./acp-protocol-schemas.js";
import { GROK_ACP_DIALECT, isGrokVendorTaskUpdate } from "./acp-dialects.js";
import { ACP_UNSENT_IMAGE_PLACEHOLDER, parseAcpImageLine } from "./acp-image-input.js";
import { GrokExitPlanTracker } from "./grok-exit-plan.js";
import {
  AcpBoundedUtf8Buffer,
  type AcpRetainedTerminalSnapshot,
} from "./acp-client-terminals.js";

export const MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES = 256 * 1024;
const MAX_ACP_NORMALIZER_TOOL_OUTPUT_CHARS = 256 * 1024;
const MAX_ACP_NORMALIZER_COMPACTION_SUMMARY_CHARS = 64 * 1024;
/** Maximum unmatched non-failed rollout prompts skipped during local untimestamped replay resync. */
const MAX_ACP_UNTIMESTAMPED_LOCAL_RESYNC_SKIP = 4;
/** Keep unmatched prompts within this lag behind the latest match so swapped prompt/steer pairs still bind. */
const MAX_ACP_UNTIMESTAMPED_REORDER_LAG = 4;
/** Maximum consecutive pending user chunks joined when recovering a multi-block prompt after a mismatch. */
const MAX_ACP_UNTIMESTAMPED_PENDING_JOIN_BLOCKS = 4;
/** Bounded two-pointer step cap for confirming a distant resync pair across duplicate digests. */
const MAX_ACP_UNTIMESTAMPED_DISTANT_PAIR_STEPS = 256;

function appendBoundedTailText(existing: string | undefined, chunk: string, maxChars: number): string {
  const combined = `${existing ?? ""}${chunk}`;
  if (combined.length <= maxChars) {
    return combined;
  }
  return combined.slice(combined.length - maxChars);
}

export type AcpSessionUpdate = {
  sessionId: string;
  update: Record<string, unknown>;
  receivedAt?: number;
  /**
   * Live clients defer Grok's durable replay terminal until session/prompt
   * resolves, which is the point at which another turn may safely start.
   */
  deferTurnCompletion?: boolean;
};

export type AcpReplayPromptIdentity = {
  receivedAt: number;
  textDigest: string;
  turnId: string;
  steerMessageId?: string;
  attachmentParts?: AppServerThreadMessagePart[];
  recordedParts?: AppServerThreadMessagePart[];
};

export type AcpReplayTurnOutcome = {
  status: "completed" | "interrupted" | "failed";
  completedAt: number;
};

export function normalizeAcpReplayPromptText(text: string): string {
  const stripped = stripAcpAgentInstructionChunk(
    stripManagedReviewContextBlock(text),
    false,
  );
  const memory = stripAgentMemoryChunk(stripped.text, undefined, true);
  return memory.text.trim();
}

export function acpReplayPromptTextDigest(text: string): string {
  return createHash("sha256").update(normalizeAcpReplayPromptText(text)).digest("hex");
}

export function readAcpReplayPromptIdentity(record: {
  receivedAt: number;
  update: Record<string, unknown>;
}): AcpReplayPromptIdentity | undefined {
  const { update, receivedAt } = record;
  const turnId = typeof update.turnId === "string" ? update.turnId : undefined;
  if (!turnId) return undefined;
  const kind =
    typeof update.sessionUpdate === "string"
      ? update.sessionUpdate
      : typeof update.session_update === "string"
        ? update.session_update
        : typeof update.kind === "string"
          ? update.kind
          : typeof update.type === "string"
            ? update.type
            : undefined;
  const steerMessageId = typeof update.messageId === "string" ? update.messageId : undefined;
  if (
    (kind === "pwragent_antigravity_prompt_identity" || kind === "pwragent_prompt_attachments")
    && typeof update.textDigest === "string"
  ) {
    const attachmentParts = readAcpMessageParts(update, "attachmentParts")?.filter(
      (part) => part.type !== "text",
    );
    return {
      turnId,
      receivedAt,
      ...(steerMessageId ? { steerMessageId } : {}),
      textDigest: update.textDigest,
      ...(attachmentParts?.length ? { attachmentParts } : {}),
    };
  }
  if (
    (kind === "pwragent_user_prompt" || kind === "pwragent_steered_user_prompt")
    && typeof update.prompt === "string"
  ) {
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

export type AcpSessionReplayNormalizerOptions = ReadAcpFileEditOptions & {
  grok?: boolean;
  replayKit?: AcpReplayKit;
  surfaceThoughtsAsMessages?: boolean;
  /** Scope provider message IDs after a handoff, keeping the original segment's IDs intact. */
  workspaceSessionId?: string;
};

export type AcpReplayKit = Pick<typeof import("@pwrdrvr/agent-acp"),
  "AcpSessionNormalizer" | "defaultQuirks" | "toolCallFromUpdate">;

export async function loadAcpReplayKit(): Promise<AcpReplayKit> {
  // Loading the package root also loads the ACP SDK. Keep that graph out of
  // owner startup until a caller initializes an ACP client or reads a replay.
  return await import("@pwrdrvr/agent-acp");
}

export function shouldSurfaceAcpThoughtsAsMessages(_backendId: string): boolean {
  // ACP `agent_thought_chunk` updates now normalize into collapsible
  // `type: "reasoning"` entries across all ACP backends rather than
  // masquerading as assistant prose bubbles or being dropped.
  return false;
}

/** How to normalize the updates of the agent behind an ACP backend. */
export function acpSessionReplayNormalizerOptions(
  backendId: string,
  cwd?: string,
): AcpSessionReplayNormalizerOptions {
  return {
    wholeFileDiffContent: acpDiffContentIsWholeFile(backendId),
    antigravity: backendId === "acp:antigravity",
    grok: backendId === "acp:grok",
    ...(cwd ? { cwd } : {}),
  };
}

/**
 * Grok emits `response_completed` at the end of each model call inside a
 * `session/prompt` turn (including between an original prompt and a queued
 * `_x.ai/interject` answer). It is a response boundary, not a transcript entry.
 */
export function isAcpResponseCompletedUpdateKind(
  kind: string | undefined,
): boolean {
  return kind === "response_completed";
}

export function readAcpStreamStartMs(
  update: Record<string, unknown>,
): number | undefined {
  const meta = asRecord(update._meta);
  const raw = meta?.streamStartMs ?? meta?.stream_start_ms;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

export function isAcpInterjectionUpdate(
  update: Record<string, unknown>,
): boolean {
  return asRecord(update._meta)?.interjection === true;
}

const GROK_INTERJECTION_WRAPPER_PATTERN =
  /^The user sent a message while you were working:\s*<user_query>\r?\n([\s\S]*?)\r?\n<\/user_query>(?:\s*If the user is asking for a response[\s\S]*)?$/;

function readContentDisplayText(content: unknown): string | undefined {
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      const displayText = readContentDisplayText(block);
      if (displayText) {
        parts.push(displayText);
      }
    }
    return parts.length > 0 ? parts.join("\n") : undefined;
  }
  const record = asRecord(content);
  if (!record) {
    return undefined;
  }
  const meta = asRecord(record._meta);
  const displayText = meta?.displayText;
  return typeof displayText === "string" && displayText.length > 0
    ? displayText
    : undefined;
}

export function readAcpUserDisplayText(
  update: Record<string, unknown>,
): string | undefined {
  const explicitDisplayText = readContentDisplayText(update.content);
  if (explicitDisplayText !== undefined) {
    return explicitDisplayText;
  }
  const rawText =
    readContentText(update, "content") ?? readString(update, "text");
  if (rawText === undefined) {
    return undefined;
  }
  if (isAcpInterjectionUpdate(update)) {
    const match = GROK_INTERJECTION_WRAPPER_PATTERN.exec(rawText);
    if (match?.[1] !== undefined) {
      return match[1];
    }
  }
  return rawText;
}

export function isGrokTransientUpdateKind(kind: string | undefined): boolean {
  return (
    kind === "tool_call_delta_chunk"
    || kind === "pending_interaction"
    || kind === "interaction_resolved"
    // Folder trust reloads workspace configuration even while the thread is idle.
    || kind === "hooks_changed"
    || kind === "plugins_changed"
    // Grok publishes this after its canonical `turn_completed` update as
    // session metadata. It is not a second lifecycle event or transcript item.
    || kind === "last_turn_summary"
    // Memory flushes save durable notes before compaction or while idle.
    // They are background bookkeeping, not user turns or transcript items.
    || kind === "memory_flush_started"
    || kind === "memory_flush_completed"
    // Grok also emits lifecycle notifications for background memory dreams.
    // Keep their lifecycle bookkeeping out of live and replay transcripts too.
    || kind === "memory_dream_queued"
    || kind === "memory_dream_started"
    || kind === "memory_dream_completed"
    // A snapshot of every background command, repeated in full each time one
    // changes. The launch, output, and kill are already tool calls.
    || kind === "background_tasks"
  );
}

/**
 * ACP session metadata (`SessionUpdate::SessionInfoUpdate`) carries a session
 * title and an activity timestamp — thread metadata, never transcript content.
 * Grok Build sends it mid-turn, so treating it as an unknown update both
 * littered the transcript and split the assistant message being streamed.
 */
export function isAcpSessionMetadataUpdateKind(
  kind: string | undefined,
): boolean {
  return kind === "session_info_update";
}

/**
 * ACP `SessionUpdate::UsageUpdate` reports how full the context window is
 * (`used` of `size` tokens) and, optionally, the session's cumulative cost.
 * It is session state for the context-usage indicator, never transcript
 * content. Kimi Code 2.0.0 sends one after every turn.
 */
export function isAcpUsageUpdateKind(kind: string | undefined): boolean {
  return kind === "usage_update";
}

/**
 * Grok sends `retry_state` each time it retries a failed model request
 * (`{ type: "retrying", attempt, max_retries, reason, error_type }`) while the
 * turn stays active. One retry run becomes one transcript row.
 */
export function isAcpRetryStateUpdateKind(kind: string | undefined): boolean {
  return kind === "retry_state";
}

export function readAcpToolCallId(
  update: Record<string, unknown>,
): string | undefined {
  return (
    readString(update, "toolCallId")
    ?? readString(update, "tool_call_id")
    ?? readString(update, "id")
    ?? readString(update, "itemId")
    ?? readString(update, "item_id")
  );
}

/**
 * Extract embedded ACP `ToolCallContent::Terminal` ids (`{ type: "terminal",
 * terminalId }`) referenced by a `tool_call`, `tool_call_update`, or `terminal`
 * update, preserving order without duplicates.
 */
export function extractAcpToolCallTerminalIds(
  update: Record<string, unknown>,
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    ids.push(trimmed);
  };
  const inspectContent = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) inspectContent(item);
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    if (record.type === "terminal") {
      add(record.terminalId ?? record.terminal_id);
      return;
    }
    if (record.content !== undefined) {
      inspectContent(record.content);
    }
  };
  inspectContent(update.content);
  if (readKind(update) === "terminal") {
    add(update.terminalId ?? update.terminal_id);
  }
  return ids;
}

const ACP_TERMINAL_TRUNCATED_MARKER = "[output truncated]";
const ACP_TERMINAL_TRUNCATED_PREFIX = `${ACP_TERMINAL_TRUNCATED_MARKER}\n`;

function formatRetainedAcpTerminalOutput(
  snapshot: AcpRetainedTerminalSnapshot,
): string | undefined {
  let body = snapshot.output;
  let truncated = snapshot.truncated;
  if (body.startsWith(ACP_TERMINAL_TRUNCATED_PREFIX)) {
    body = body.slice(ACP_TERMINAL_TRUNCATED_PREFIX.length);
    truncated = true;
  } else if (body === ACP_TERMINAL_TRUNCATED_MARKER) {
    body = "";
    truncated = true;
  }
  const signalNote = snapshot.exitStatus?.signal && snapshot.exitStatus.exitCode === null
    ? `[terminated by ${snapshot.exitStatus.signal}]`
    : undefined;
  const includeSignalNote = Boolean(signalNote && !body.includes(signalNote));
  const suffixFor = (content: string): string => {
    if (!includeSignalNote || !signalNote) return "";
    if (!content) return signalNote;
    return content.endsWith("\n") ? signalNote : `\n${signalNote}`;
  };

  if (!truncated) {
    const suffix = suffixFor(body);
    if (Buffer.byteLength(body) + suffix.length <= MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES) {
      const result = `${body}${suffix}`;
      return result.length > 0 ? result : undefined;
    }
    truncated = true;
  }

  if (body.length === 0) {
    const combined = includeSignalNote && signalNote
      ? `${ACP_TERMINAL_TRUNCATED_MARKER}\n${signalNote}`
      : ACP_TERMINAL_TRUNCATED_MARKER;
    return combined;
  }

  const suffix = suffixFor(body);
  const bodyBudget = MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES - ACP_TERMINAL_TRUNCATED_PREFIX.length - suffix.length;
  const tail = new AcpBoundedUtf8Buffer(bodyBudget);
  tail.append(body);
  const slicedBody = tail.readText().output;
  const finalSuffix = suffixFor(slicedBody);
  return `${ACP_TERMINAL_TRUNCATED_PREFIX}${slicedBody}${finalSuffix}`;
}

/**
 * Enrich an ACP `tool_call` / `tool_call_update` referencing
 * `ToolCallContent::Terminal` with bounded live or post-release retained
 * terminal snapshots so inline transcript output survives `terminal/release`.
 */
export function enrichAcpToolUpdateWithTerminalSnapshots(
  update: Record<string, unknown>,
  resolveTerminal: (terminalId: string) => AcpRetainedTerminalSnapshot | undefined,
  boundTerminalIds?: readonly string[],
): Record<string, unknown> {
  const terminalIds = boundTerminalIds && boundTerminalIds.length > 0
    ? boundTerminalIds
    : extractAcpToolCallTerminalIds(update);
  if (terminalIds.length === 0) {
    return update;
  }
  const snapshots = terminalIds
    .map((terminalId) => resolveTerminal(terminalId))
    .filter((snapshot): snapshot is AcpRetainedTerminalSnapshot => snapshot !== undefined);
  if (snapshots.length === 0) {
    return update;
  }
  const first = snapshots[0]!;
  const last = snapshots[snapshots.length - 1]!;
  const formattedOutputs = snapshots
    .map((snapshot) => formatRetainedAcpTerminalOutput(snapshot))
    .filter((value): value is string => value !== undefined);
  let combinedOutput: string | undefined;
  if (formattedOutputs.length === 1) {
    combinedOutput = formattedOutputs[0];
  } else if (formattedOutputs.length > 1) {
    const combined = new AcpBoundedUtf8Buffer(MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES);
    for (const [index, output] of formattedOutputs.entries()) {
      if (index > 0) combined.append("\n");
      combined.append(output);
    }
    if (!combined.truncated) {
      combinedOutput = combined.readText().output;
    } else {
      const tailBudget = MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES - ACP_TERMINAL_TRUNCATED_PREFIX.length;
      const tail = combined.readTailText(tailBudget).output;
      combinedOutput = tail.startsWith(ACP_TERMINAL_TRUNCATED_MARKER)
        ? tail
        : `${ACP_TERMINAL_TRUNCATED_PREFIX}${tail}`;
    }
  }
  const enriched: Record<string, unknown> = { ...update };
  if (!readAcpToolCommand(update) && first.displayCommand) {
    enriched.command = first.displayCommand;
  }
  if (!readString(update, "cwd") && first.cwd) {
    enriched.cwd = first.cwd;
  }
  if (combinedOutput !== undefined) {
    enriched.output = combinedOutput;
  }
  if (readNumber(update, "exitCode") === undefined) {
    const failingExitCode = snapshots.find(
      (snapshot) =>
        snapshot.exitStatus !== null
        && snapshot.exitStatus.exitCode !== null
        && snapshot.exitStatus.exitCode !== 0,
    )?.exitStatus?.exitCode;
    const resolvedExitCode = failingExitCode ?? last.exitStatus?.exitCode;
    if (resolvedExitCode !== null && resolvedExitCode !== undefined) {
      enriched.exitCode = resolvedExitCode;
    }
  }
  if (
    readToolActivityStatus(update) === undefined
    && snapshots.every((snapshot) => snapshot.exitStatus !== null)
  ) {
    const failed = snapshots.some(
      (snapshot) =>
        snapshot.exitStatus !== null
        && (
          (snapshot.exitStatus.exitCode !== null && snapshot.exitStatus.exitCode !== 0)
          || Boolean(snapshot.exitStatus.signal)
        ),
    );
    enriched.status = failed ? "failed" : "completed";
  }
  return enriched;
}

type InferredAcpTurn = {
  id: string;
  indexes: number[];
  lastEntryAt?: number;
  sawFinalResponse: boolean;
  startedAt?: number;
};

/**
 * ACP session/load history has ordered transcript phases but no turn IDs.
 * Fill only missing metadata: a user message opens a window, while lifecycle
 * metadata, a later user message, or an idle replay boundary closes it.
 * Assistant delivery alone is not a lifecycle boundary.
 */
export function inferAcpReplayTurns(
  replay: AppServerThreadReplay,
): AppServerThreadReplay {
  const entries: AppServerThreadEntry[] = replay.entries.map((entry) => ({
    ...entry,
  }));
  // Provider session/load replays can stamp untimestamped messages with reload
  // time while tool calls in the same turn keep their real historical
  // timestamps. Clamp non-monotonic timestamps backward along provider wire
  // order so an earlier row never carries a timestamp after a later row.
  let minSubsequentCreatedAt: number | undefined;
  const clampedMessageTimes = new Map<string, number>();
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry || typeof entry.createdAt !== "number") {
      continue;
    }
    if (
      minSubsequentCreatedAt !== undefined
      && entry.createdAt > minSubsequentCreatedAt
    ) {
      entries[index] = { ...entry, createdAt: minSubsequentCreatedAt };
      if (entry.type === "message") {
        clampedMessageTimes.set(entry.id, minSubsequentCreatedAt);
      }
    } else {
      minSubsequentCreatedAt = entry.createdAt;
    }
  }
  const messages = clampedMessageTimes.size > 0
    ? replay.messages.map((message) => {
        const clamped = clampedMessageTimes.get(message.id);
        return clamped !== undefined && clamped !== message.createdAt
          ? { ...message, createdAt: clamped }
          : message;
      })
    : replay.messages;
  let active: InferredAcpTurn | undefined;

  const applyActiveTurn = (
    status: AppServerThreadTurnStatus,
    completedAt?: number,
  ): void => {
    if (!active) {
      return;
    }
    for (const index of active.indexes) {
      const entry = entries[index];
      if (!entry || entry.turn) {
        continue;
      }
      const settledReasoning =
        entry.type === "reasoning"
        && entry.status === "in_progress"
        && status !== "in_progress"
          ? {
              status: "completed" as const,
              ...(completedAt !== undefined
                ? {
                    completedAt,
                    ...(entry.createdAt !== undefined
                      ? { durationMs: Math.max(0, completedAt - entry.createdAt) }
                      : {}),
                  }
                : {}),
            }
          : {};
      entries[index] = {
        ...entry,
        ...settledReasoning,
        turn: {
          id: active.id,
          status,
          ...(active.startedAt !== undefined
            ? { startedAt: active.startedAt }
            : {}),
          ...(completedAt !== undefined ? { completedAt } : {}),
          ...(active.startedAt !== undefined && completedAt !== undefined
            ? { durationMs: Math.max(0, completedAt - active.startedAt) }
            : {}),
        },
      };
    }
  };
  const settleActive = (
    status: Exclude<AppServerThreadTurnStatus, "in_progress">,
    completedAt?: number,
  ): void => {
    applyActiveTurn(status, completedAt);
    active = undefined;
  };
  const settleAtBoundary = (): void => {
    if (!active) {
      return;
    }
    settleActive(
      active.sawFinalResponse ? "completed" : "interrupted",
      active.lastEntryAt,
    );
  };

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) {
      continue;
    }
    const isUserMessage = entry.type === "message" && entry.role === "user";
    if (isUserMessage) {
      const turnId = entry.turn?.id ?? `inferred:${entry.id}`;
      if (active?.id === turnId) {
        if (!entry.turn) {
          active.indexes.push(index);
        }
        active.lastEntryAt = entry.createdAt ?? active.lastEntryAt;
        continue;
      }
      settleAtBoundary();
      active = {
        id: turnId,
        indexes: entry.turn ? [] : [index],
        lastEntryAt: entry.createdAt,
        sawFinalResponse: false,
        startedAt: entry.turn?.startedAt ?? entry.createdAt,
      };
      continue;
    }
    if (!active) {
      continue;
    }
    if (entry.turn && entry.turn.id !== active.id) {
      settleAtBoundary();
      continue;
    }
    if (!entry.turn) {
      active.indexes.push(index);
    }
    active.lastEntryAt = entry.createdAt ?? active.lastEntryAt;
    if (isSettledTurnStatus(entry.turn?.status)) {
      settleActive(
        entry.turn.status,
        entry.turn.completedAt ?? entry.createdAt,
      );
      continue;
    }
    if (
      entry.type === "message"
      && entry.role === "assistant"
      && entry.phase === "final"
    ) {
      active.sawFinalResponse = true;
    }
  }

  if (replay.threadStatus === "idle") {
    settleAtBoundary();
  } else {
    applyActiveTurn("in_progress");
  }
  return {
    ...replay,
    entries,
    messages,
  };
}

function isSettledTurnStatus(
  status: AppServerThreadTurnStatus | undefined,
): status is Exclude<AppServerThreadTurnStatus, "in_progress"> {
  return Boolean(status && status !== "in_progress");
}

export type AcpSessionReasoningDelta = {
  itemId: string;
  contentIndex: number;
  delta: string;
  reopened: boolean;
  entry: AppServerThreadReasoningEntry;
};

export class AcpSessionReplayNormalizer {
  private readonly kitPlanNormalizer?: AcpSessionNormalizer;
  private _revision = 0;
  private entries: AppServerThreadEntry[] = [];
  private messages: AppServerThreadMessage[] = [];
  // Arrays own replay order; indexes refer to slots, not entry objects (turn
  // completion replaces objects). Rebuild only when removing/retyping entries.
  private readonly messageIndexes = new Map<string, number>();
  private readonly entryIndexes = new Map<string, number>();
  private readonly typedEntryIndexes = new Map<string, number>();
  private readonly turnEntryIndexes = new Map<string, Set<number>>();
  private lastErrorIndex?: number;
  private lastUserMessageIndex?: number;
  private lastAssistantMessageIndex?: number;
  private status: AppServerThreadStatus = "idle";
  private latestContextWindow?: AppServerThreadReplay["contextWindow"];
  private latestReportedCost?: NonNullable<AppServerThreadReplay["contextWindow"]>["cost"];
  private currentTurnId?: string;
  private currentTurnStartedAt?: number;
  private activeAssistantMessageId?: string;
  private activeReasoningId?: string;
  private activeReasoningEntry?: AppServerThreadReasoningEntry;
  private currentResponseReasoningId?: string;
  private activeReasoningChunkBoundary = false;
  private activeStreamStartMs?: number;
  private lastVendorTaskActivity?: AppServerThreadActivityEntry;
  private lastAppliedReasoningDelta?: AcpSessionReasoningDelta;
  private assistantMessageSequence = 0;
  private reasoningSequence = 0;
  private sessionAssistantMessageSequence = 0;
  private sessionReasoningSequence = 0;
  private generatedMessageSequence = 0;
  private readonly knownToolCallIds = new Set<string>();
  private readonly grokExitPlan = new GrokExitPlanTracker();
  /**
   * The tool identity each call declared. Grok opens every call with its
   * internal tool name as the title and sends the descriptive title later,
   * on updates that do not always repeat the identity.
   */
  private readonly providerTools = new Map<string, AcpProviderTool>();
  /**
   * The file or directory each read-only call named. Grok's completing update
   * can drop the input that names it, and its title is the absolute path.
   */
  private readonly fileReads = new Map<string, AcpFileRead>();
  private readonly invokeSubAgents = new Map<string, AcpInvokeSubAgentDetails>();
  /**
   * Each launch's role, for as long as its row is in the transcript. A worker
   * can be opened many turns after the call details above are cleared.
   */
  private readonly invokeSubAgentRoles = new Map<string, string>();
  /** The retry run whose row is still in progress, if any. */
  private openRetry?: { id: string; attempts: number };
  /** The automatic compaction whose row is still in progress, if any. */
  private openCompactionId?: string;
  private readonly streamedCompactionIds = new Set<string>();
  private readonly v2TerminalBuffers = new Map<string, AcpBoundedUtf8Buffer>();
  private readonly subAgents = new Map<string, AcpSubAgentState>();
  private providerPromptReplay?: {
    prompts: AcpReplayPromptIdentity[];
    steeredTurns: Set<string>;
    nextIndex: number;
    attachmentNextIndex: number;
    indexesByDigest: Map<string, number[]>;
    attachmentIndexesByDigest: Map<string, number[]>;
    nextAttachmentFrom: Int32Array;
    nextUnrejectedPromptFrom: Int32Array;
    matchedPrompts: Uint8Array;
    rejectedPrompts: Uint8Array;
    useLocalTimestamps: boolean;
    localPromptAt?: number;
    lastMatchedIndex?: number;
    lastMatchedPromptAt?: number;
    ambiguousThrough?: number;
    pendingResyncDigest?: string;
    pendingText?: Array<{
      update: AcpSessionUpdate;
      createdAt: number;
      text: string;
      triggeredAmbiguous?: boolean;
    }>;
  };
  /** Filename from a preceding synthetic image-annotation chunk, for a following image chunk. */
  private pendingUserImageAlt?: string;
  /** Queued filenames extracted from mixed text+annotation or multi-annotation chunks. */
  private pendingUserImageAlts: string[] = [];
  /** Message ID of a tentative synthetic filename-annotation bubble that an image chunk can fold. */
  private pendingSyntheticImageAnnotation?: { messageId: string; fileName: string };
  /** Counts provider `data:` image chunks already satisfied by overlay image parts on a message. */
  private readonly absorbedProviderImages = new Map<string, number>();
  /** Overlay-supplied image parts attached to each user message during provider replay. */
  private readonly overlayImageParts = new Map<string, AppServerThreadImagePart[]>();
  /** Counts synthetic filename annotations already matched to each `(messageId, fileName)`. */
  private readonly matchedImageAnnotations = new Map<string, number>();

  /** How this session's edits are read; the workspace can arrive later. */
  private fileEditOptions: ReadAcpFileEditOptions;

  constructor(private readonly options: AcpSessionReplayNormalizerOptions = {}) {
    const kit = options.replayKit;
    this.kitPlanNormalizer = kit ? new kit.AcpSessionNormalizer({ quirks: kit.defaultQuirks() }) : undefined;
    this.fileEditOptions = {
      wholeFileDiffContent: options.wholeFileDiffContent,
      antigravity: options.antigravity,
      cwd: options.cwd,
    };
  }

  /** Monotonic revision incremented on every state mutation of this normalizer. */
  get revision(): number {
    return this._revision;
  }

  /**
   * Names later edits relative to the session's workspace. A live session can
   * receive updates before its metadata, and with it the workspace, is stored.
   */
  setWorkspace(cwd: string): void {
    if (this.fileEditOptions.cwd === cwd) return;
    this._revision += 1;
    this.fileEditOptions = { ...this.fileEditOptions, cwd };
  }

  beginProviderPromptReplay(
    prompts: AcpReplayPromptIdentity[],
    useLocalTimestamps = false,
    outcomes?: ReadonlyMap<string, AcpReplayTurnOutcome>,
  ): void {
    this._revision += 1;
    const indexesByDigest = new Map<string, number[]>();
    const attachmentIndexesByDigest = new Map<string, number[]>();
    const nextAttachmentFrom = new Int32Array(prompts.length + 1);
    const nextUnrejectedPromptFrom = new Int32Array(prompts.length + 1);
    const matchedPrompts = new Uint8Array(prompts.length);
    const rejectedPrompts = new Uint8Array(prompts.length);
    let nextAttachment = prompts.length;
    let nextUnrejected = prompts.length;
    for (let index = prompts.length - 1; index >= 0; index -= 1) {
      const prompt = prompts[index]!;
      if (prompt.attachmentParts?.length) {
        nextAttachment = index;
      }
      if (outcomes?.get(prompt.turnId)?.status === "failed") {
        rejectedPrompts[index] = 1;
      } else {
        nextUnrejected = index;
      }
      nextAttachmentFrom[index] = nextAttachment;
      nextUnrejectedPromptFrom[index] = nextUnrejected;
    }
    nextAttachmentFrom[prompts.length] = prompts.length;
    nextUnrejectedPromptFrom[prompts.length] = prompts.length;
    for (let index = 0; index < prompts.length; index += 1) {
      const prompt = prompts[index]!;
      const bucket = indexesByDigest.get(prompt.textDigest);
      if (bucket) {
        bucket.push(index);
      } else {
        indexesByDigest.set(prompt.textDigest, [index]);
      }
      if (prompt.attachmentParts?.length) {
        const attachmentBucket = attachmentIndexesByDigest.get(prompt.textDigest);
        if (attachmentBucket) {
          attachmentBucket.push(index);
        } else {
          attachmentIndexesByDigest.set(prompt.textDigest, [index]);
        }
      }
    }
    this.providerPromptReplay = {
      prompts,
      steeredTurns: new Set(prompts.filter((prompt) => prompt.steerMessageId).map((prompt) => prompt.turnId)),
      nextIndex: 0,
      attachmentNextIndex: 0,
      indexesByDigest,
      attachmentIndexesByDigest,
      nextAttachmentFrom,
      nextUnrejectedPromptFrom,
      matchedPrompts,
      rejectedPrompts,
      useLocalTimestamps,
    };
    this.pendingUserImageAlt = undefined;
    this.pendingUserImageAlts = [];
    this.pendingSyntheticImageAnnotation = undefined;
    this.absorbedProviderImages.clear();
    this.overlayImageParts.clear();
    this.matchedImageAnnotations.clear();
  }

  endProviderPromptReplay(completedAt: number | undefined): void {
    this._revision += 1;
    this.flushProviderPromptText();
    const lastMatchedPromptAt = this.providerPromptReplay?.lastMatchedPromptAt;
    completedAt ??= this.providerPromptReplay?.localPromptAt;
    this.providerPromptReplay = undefined;
    this.pendingUserImageAlt = undefined;
    this.pendingUserImageAlts = [];
    this.pendingSyntheticImageAnnotation = undefined;
    this.absorbedProviderImages.clear();
    this.overlayImageParts.clear();
    this.matchedImageAnnotations.clear();
    if (completedAt !== undefined || lastMatchedPromptAt !== undefined) {
      this.clampNonMonotonicTimestamps();
    }
    if (this.currentTurnId && completedAt !== undefined) {
      this.recordTurnFinished(this.currentTurnId, completedAt);
    }
  }

  mergeLocalAntigravityHistory(
    local: AppServerThreadReplay,
    outcomes: ReadonlyMap<string, AcpReplayTurnOutcome>,
  ): void {
    this._revision += 1;
    const replay = this.replay();
    const localIds = new Set(local.entries.map(({ id }) => id));
    const unmatchedUserPrompts = new Map<string, number>();
    const assistantTurns = new Set<string>();
    for (const entry of replay.entries) {
      if (entry.type !== "message") continue;
      if (entry.role === "assistant" && entry.turn?.id) assistantTurns.add(entry.turn.id);
      if (entry.role === "user" && !localIds.has(entry.id)) {
        const digest = acpReplayPromptTextDigest(entry.text);
        unmatchedUserPrompts.set(digest, (unmatchedUserPrompts.get(digest) ?? 0) + 1);
      }
    }
    const entries = local.entries.filter((entry) => {
      if (entry.type !== "message") return true;
      if (entry.role === "assistant") return !entry.turn?.id || !assistantTurns.has(entry.turn.id);
      if (this.messageIndexes.has(entry.id)) return false;
      if (entry.turn?.id && outcomes.get(entry.turn.id)?.status === "failed") return true;
      const digest = acpReplayPromptTextDigest(entry.text);
      const matches = unmatchedUserPrompts.get(digest) ?? 0;
      if (matches === 0) return true;
      unmatchedUserPrompts.set(digest, matches - 1);
      return false;
    });
    const kept = new Set(entries.map(({ id }) => id));
    const merged = mergeAcpSyntheticHistory(replay, {
      ...local,
      entries,
      messages: local.messages.filter(({ id }) => kept.has(id)),
    });
    this.entries = merged.entries;
    this.messages = merged.messages;
    this.rebuildEntryIndexes();
    this.rebuildMessageIndexes();
    for (const [turnId, { status, completedAt }] of outcomes) {
      this.completeTurnEntries(turnId, status, completedAt);
    }
  }

  private clampNonMonotonicTimestamps(): void {
    let minFollowingCreatedAt: number | undefined;
    let clampedMessageIds: Map<string, number> | undefined;
    const minCreatedAtByTurnId = new Map<string, number>();
    let anyTurnStartedAtNeedsClamp = false;
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index]!;
      const createdAt = entry.createdAt;
      if (typeof createdAt !== "number") {
        continue;
      }
      let effectiveCreatedAt = createdAt;
      if (minFollowingCreatedAt !== undefined && createdAt > minFollowingCreatedAt) {
        effectiveCreatedAt = minFollowingCreatedAt;
        this.entries[index] = {
          ...entry,
          createdAt: effectiveCreatedAt,
        };
        if (entry.type === "message") {
          clampedMessageIds ??= new Map<string, number>();
          clampedMessageIds.set(entry.id, effectiveCreatedAt);
        }
      } else {
        minFollowingCreatedAt = createdAt;
      }
      const turnId = entry.turn?.id;
      if (turnId) {
        const prevTurnMin = minCreatedAtByTurnId.get(turnId);
        if (prevTurnMin === undefined || effectiveCreatedAt < prevTurnMin) {
          minCreatedAtByTurnId.set(turnId, effectiveCreatedAt);
        }
        if (
          typeof entry.turn?.startedAt === "number"
          && entry.turn.startedAt > effectiveCreatedAt
        ) {
          anyTurnStartedAtNeedsClamp = true;
        }
      }
    }
    if (anyTurnStartedAtNeedsClamp) {
      for (let index = 0; index < this.entries.length; index += 1) {
        const entry = this.entries[index]!;
        const turn = entry.turn;
        if (!turn || typeof turn.startedAt !== "number") {
          continue;
        }
        const turnMin = minCreatedAtByTurnId.get(turn.id);
        if (turnMin !== undefined && turn.startedAt > turnMin) {
          const nextTurn = {
            ...turn,
            startedAt: turnMin,
            ...(typeof turn.completedAt === "number"
              ? { durationMs: Math.max(0, turn.completedAt - turnMin) }
              : {}),
          };
          this.entries[index] = {
            ...entry,
            turn: nextTurn,
          };
        }
      }
    }
    if (this.currentTurnId && this.currentTurnStartedAt !== undefined) {
      const currentTurnMin = minCreatedAtByTurnId.get(this.currentTurnId);
      if (currentTurnMin !== undefined && this.currentTurnStartedAt > currentTurnMin) {
        this.currentTurnStartedAt = currentTurnMin;
      }
    }
    if (clampedMessageIds) {
      for (let index = 0; index < this.messages.length; index += 1) {
        const message = this.messages[index]!;
        const clampedAt = clampedMessageIds.get(message.id);
        if (clampedAt !== undefined) {
          this.messages[index] = {
            ...message,
            createdAt: clampedAt,
          };
        }
      }
    }
  }

  private beginTurn(turnId: string, createdAt: number): void {
    this.settleOpenRetry("completed");
    this.settleOpenCompaction("cancelled");
    this.removeCurrentAgentWaitingActivity();
    this.endActiveModelResponse(createdAt);
    this.currentTurnId = turnId;
    this.currentTurnStartedAt = createdAt;
    this.assistantMessageSequence = 0;
    this.reasoningSequence = 0;
    this.knownToolCallIds.clear();
    // A call's identity matters only while its updates arrive. Keeping every
    // call's for the whole session would grow without bound.
    this.providerTools.clear();
    this.fileReads.clear();
    this.invokeSubAgents.clear();
    this.status = "active";
  }

  recordUserPrompt(params: {
    sessionId: string;
    prompt: string;
    parts?: AppServerThreadMessagePart[];
    turnId: string;
    receivedAt?: number;
    waitingForAgent?: boolean;
  }): AppServerThreadReplay {
    this._revision += 1;
    const createdAt = params.receivedAt ?? Date.now();
    const id = `user:${params.turnId}`;
    const normalizedPrompt = normalizeUserPrompt(params.prompt, params.parts);
    this.beginTurn(params.turnId, createdAt);
    this.upsertMessage({
      id,
      role: "user",
      text: normalizedPrompt.text,
      ...(normalizedPrompt.parts?.length ? { parts: normalizedPrompt.parts } : {}),
      createdAt,
    });
    if (params.waitingForAgent) {
      this.upsertAgentWaitingActivity(params.turnId, createdAt);
    }
    return this.replay();
  }

  /**
   * Records a mid-turn steer message inside the active turn without replacing
   * the initial prompt (`user:<turnId>`), resetting assistant numbering, or
   * clearing in-flight tool tracking. Closes the open assistant bubble so later
   * chunks start a new message after the operator's steering text.
   */
  recordSteeredUserPrompt(params: {
    sessionId: string;
    messageId: string;
    prompt: string;
    parts?: AppServerThreadMessagePart[];
    turnId?: string;
    receivedAt?: number;
  }): AppServerThreadReplay {
    this._revision += 1;
    const createdAt = params.receivedAt ?? Date.now();
    const normalizedPrompt = normalizeUserPrompt(params.prompt, params.parts);
    const activeTurnId = params.turnId ?? this.currentTurnId;
    if (activeTurnId) {
      this.removeAgentWaitingActivity(activeTurnId);
    }
    this.endActiveModelResponse(createdAt);
    this.upsertMessage({
      id: params.messageId,
      role: "user",
      text: normalizedPrompt.text,
      ...(normalizedPrompt.parts?.length ? { parts: normalizedPrompt.parts } : {}),
      createdAt,
    });
    this.status = "active";
    return this.replay();
  }

  recordTurnFinished(
    turnId?: string,
    completedAt = Date.now(),
    status: "completed" | "interrupted" = "completed",
  ): AppServerThreadReplay {
    this._revision += 1;
    const completedTurnId = turnId ?? this.currentTurnId;
    const settledStatus = status === "interrupted" ? "cancelled" : "completed";
    this.settleOpenRetry(settledStatus);
    this.settleOpenCompaction(settledStatus);
    if (completedTurnId) {
      this.removeAgentWaitingActivity(completedTurnId);
      this.completeTurnEntries(completedTurnId, status, completedAt);
    } else {
      this.removeCurrentAgentWaitingActivity();
    }
    if (!turnId || this.currentTurnId === turnId) {
      this.currentTurnId = undefined;
      this.currentTurnStartedAt = undefined;
    }
    this.endActiveModelResponse(completedAt);
    this.knownToolCallIds.clear();
    this.status = "idle";
    return this.replay();
  }

  recordTurnFailed(params: {
    sessionId: string;
    turnId: string;
    error: string;
    errorCode?: string | number;
    httpStatusCode?: number;
    receivedAt?: number;
  }): AppServerThreadReplay {
    this._revision += 1;
    const createdAt = params.receivedAt ?? Date.now();
    this.settleOpenRetry("failed");
    this.settleOpenCompaction("failed");
    this.removeAgentWaitingActivity(params.turnId);
    this.completeTurnEntries(params.turnId, "failed", createdAt);
    if (this.currentTurnId === params.turnId) {
      this.currentTurnId = undefined;
      this.currentTurnStartedAt = undefined;
    }
    this.endActiveModelResponse(createdAt);
    this.knownToolCallIds.clear();
    this.status = "idle";
    this.upsertActivity(turnFailureEntry(threadTurnError(params.turnId, {
      message: params.error, errorCode: params.errorCode, httpStatusCode: params.httpStatusCode,
    }, createdAt)));
    return this.replay();
  }

  rewindToPromptIndex(
    targetPromptIndex: number,
    options: { missingTarget?: "clear" | "throw" } = {},
  ): AppServerThreadReplay {
    if (!Number.isInteger(targetPromptIndex) || targetPromptIndex < 0) {
      throw new Error("ACP rewind target must be a non-negative prompt index");
    }
    this._revision += 1;
    let promptIndex = 0;
    let boundary = this.entries.length;
    for (let index = 0; index < this.entries.length; index += 1) {
      const entry = this.entries[index];
      if (entry?.type !== "message" || entry.role !== "user") {
        continue;
      }
      if (promptIndex === targetPromptIndex) {
        boundary = index;
        break;
      }
      promptIndex += 1;
    }
    if (boundary === this.entries.length && promptIndex <= targetPromptIndex) {
      if (options.missingTarget !== "clear") {
        throw new Error(`ACP rewind target ${targetPromptIndex} was not found`);
      }
      // The provider is authoritative after it accepts an irreversible
      // rewind. If local history was incomplete, retaining any of it would
      // risk showing turns that Grok has already discarded. Clear the replay
      // and let session/load hydrate the provider's retained branch.
      boundary = 0;
    }

    this.entries = this.entries.slice(0, boundary);
    const retainedMessageIds = new Set(
      this.entries
        .filter(
          (entry): entry is AppServerThreadEntry & { type: "message" } =>
            entry.type === "message",
        )
        .map((entry) => entry.id),
    );
    this.messages = this.messages.filter((message) =>
      retainedMessageIds.has(message.id)
    );
    this.rebuildEntryIndexes();
    this.rebuildMessageIndexes();
    this.currentTurnId = undefined;
    this.currentTurnStartedAt = undefined;
    this.activeAssistantMessageId = undefined;
    this.activeReasoningId = undefined;
    this.activeReasoningEntry = undefined;
    this.currentResponseReasoningId = undefined;
    this.activeReasoningChunkBoundary = false;
    this.activeStreamStartMs = undefined;
    this.lastAppliedReasoningDelta = undefined;
    this.assistantMessageSequence = 0;
    this.reasoningSequence = 0;
    this.knownToolCallIds.clear();
    this.invokeSubAgents.clear();
    for (const launch of this.invokeSubAgentRoles.keys()) {
      if (!this.typedEntryIndexes.has(`activity:${launch}`)) this.invokeSubAgentRoles.delete(launch);
    }
    this.openRetry = undefined;
    this.openCompactionId = undefined;
    this.streamedCompactionIds.clear();
    this.v2TerminalBuffers.clear();
    this.subAgents.clear();
    this.latestContextWindow = undefined;
    this.status = "idle";
    return this.replay();
  }

  apply(update: AcpSessionUpdate): AppServerThreadReplay {
    this._revision += 1;
    this.lastVendorTaskActivity = undefined;
    this.lastAppliedReasoningDelta = undefined;
    const kind = readKind(update.update);
    if (this.providerPromptReplay?.pendingText && kind !== "user_message_chunk" && !isAcpSessionMetadataUpdateKind(kind)
      && !isAcpUsageUpdateKind(kind) && kind !== "available_commands_update"
      && kind !== "config_option_update" && kind !== "current_mode_update" && kind !== "model_changed") {
      this.flushProviderPromptText();
    }
    const createdAt =
      readAcpUpdateTimestamp(update.update)
      ?? (kind === "user_message_chunk" ? undefined : this.providerPromptReplay?.localPromptAt)
      ?? update.receivedAt
      ?? Date.now();
    if (this.options.grok) {
      const meta = asRecord(update.update._meta);
      if (kind === "user_message_chunk" && meta?.syntheticPrompt === true && meta.hideFromScrollback === true) {
        return this.replay();
      }
      // Live queue snapshots aren't replayed. Grok retains the same prompt
      // identity on historical assistant chunks, including folded messages.
      const id = kind === "turn_started" ? update.update.turnId : meta?.promptId;
      if (isGrokWakePrompt(id) && id !== this.currentTurnId
        && (kind === "turn_started" || kind === "agent_message_chunk" || kind === "agent_thought_chunk"
          || kind === "tool_call" || kind === "tool_call_update")) {
        this.beginTurn(id, createdAt);
      }
    }
    if (this.openRetry && isAcpModelProgressUpdate(kind, update.update)) {
      // Any output after a retry means the model answered.
      this.settleOpenRetry("completed");
    }
    const isAssistantTextUpdate =
      kind === "agent_message_chunk" || kind === "agent_thought_chunk";

    if (isAssistantTextUpdate || kind === "turn_started" || kind === "turn_completed" || kind === "turn_finished") {
      this.insideAgentInstructionBlock = false;
      this.pendingUserImageAlt = undefined;
      this.pendingUserImageAlts = [];
      this.pendingSyntheticImageAnnotation = undefined;
      if (this.pendingAgentMemoryChunk && !this.agentMemoryChunk?.insideBlock) {
        const pending = this.pendingAgentMemoryChunk;
        this.appendUserMessageText(pending.update, pending.createdAt, this.agentMemoryChunk?.pending ?? "");
      }
      this.pendingAgentMemoryChunk = undefined;
      this.agentMemoryChunk = undefined;
    }
    if (isAssistantTextUpdate) {
      // A change in `params._meta.streamStartMs` marks a new model call within
      // the same turn (for example, Grok answering a queued `_x.ai/interject`
      // after finishing call #1). Split both assistant bubbles and reasoning
      // blocks at that boundary while keeping mid-response thoughts intact.
      const streamStartMs = readAcpStreamStartMs(update.update);
      if (
        streamStartMs !== undefined
        && this.activeStreamStartMs !== undefined
        && streamStartMs !== this.activeStreamStartMs
      ) {
        this.endActiveModelResponse(createdAt);
      }
      if (streamStartMs !== undefined) {
        this.activeStreamStartMs = streamStartMs;
      }

      const text =
        readContentText(update.update, "content") ??
        readString(update.update, "text") ??
        "";
      if (text.trim() && !isModeUpdateMarker(text) && this.currentTurnId) {
        this.removeAgentWaitingActivity(this.currentTurnId);
      }
      if (kind === "agent_message_chunk") {
        this.applyAgentMessageChunk(update, createdAt);
      } else {
        this.applyAgentThoughtChunk(update, createdAt);
      }
    } else if (kind === "user_message_chunk") {
      this.endActiveModelResponse(createdAt);
      if (!this.providerPromptReplay) this.knownToolCallIds.clear();
      this.applyUserMessageChunk(update, createdAt);
    } else if (kind === "available_commands_update") {
      // Command metadata belongs in provider capabilities, not the transcript.
    } else if (
      kind === "config_option_update" ||
      kind === "current_mode_update" ||
      kind === "model_changed"
    ) {
      // Runtime configuration changes belong in ACP session metadata.
    } else if (isAcpResponseCompletedUpdateKind(kind)) {
      // End-of-model-call boundary (e.g. Grok `_x.ai/session_notification`
      // `response_completed`): close the current assistant bubble and reasoning
      // block so a subsequent model call in the same turn starts fresh bubbles.
      this.endActiveModelResponse(createdAt);
    } else if (isGrokTransientUpdateKind(kind)) {
      // Grok emits these transient xAI extension updates in addition to the
      // canonical ACP tool calls and permission requests. They are transport
      // state, not transcript entries, and must not split assistant bubbles.
    } else if (isAcpSessionMetadataUpdateKind(kind)) {
      // Session title/timestamp metadata. The title is consumed by
      // readAcpTopicTitle on the acp-client side.
    } else if (isAcpUsageUpdateKind(kind)) {
      // Context-window fill and cumulative session cost. Not a transcript
      // entry, but preserved on `replay().contextWindow` so thread reloads
      // retain the latest reading and reported cost.
      const cost = parseAcpUsageUpdateCost(update.update);
      if (cost) {
        this.latestReportedCost = cost;
      }
      const usedTokens = readNumber(update.update, "used");
      const modelContextWindow = readNumber(update.update, "size");
      if (
        usedTokens !== undefined
        && Number.isFinite(usedTokens)
        && usedTokens >= 0
        && modelContextWindow !== undefined
        && Number.isFinite(modelContextWindow)
        && modelContextWindow > 0
      ) {
        const effectiveCost = cost ?? this.latestReportedCost;
        this.latestContextWindow = {
          usedTokens,
          modelContextWindow,
          ...(effectiveCost ? { cost: effectiveCost } : {}),
        };
      } else if (cost && this.latestContextWindow) {
        this.latestContextWindow = {
          ...this.latestContextWindow,
          cost,
        };
      }
    } else if (isAcpRetryStateUpdateKind(kind)) {
      // Not a message boundary: the assistant bubble stays open, as it does
      // for an unrecognized kind.
      this.upsertRetryActivity(update, createdAt);
    } else if (kind === "image_dropped") {
      this.removeCurrentAgentWaitingActivity();
      this.upsertActivity(imageDroppedActivity(update, createdAt));
    } else if (
      kind === "auto_compact_started" || kind === "auto_compact_completed"
    ) {
      if (kind === "auto_compact_completed") {
        this.latestContextWindow = undefined;
      }
      this.removeCurrentAgentWaitingActivity();
      this.upsertCompactionActivity(update, kind, createdAt);
    } else if (
      kind === "compaction_update" || kind === "compaction_summary_chunk"
    ) {
      const parsedCompaction = kind === "compaction_update"
        ? parseAcpCompactionUpdate(update.update)
        : undefined;
      if (
        parsedCompaction?.kind === "compaction_update"
        && parsedCompaction.status === "completed"
      ) {
        this.latestContextWindow = undefined;
      }
      this.removeCurrentAgentWaitingActivity();
      this.upsertStandardCompactionActivity(update, createdAt);
    } else if (kind === "notice") {
      this.removeCurrentAgentWaitingActivity();
      this.upsertNoticeActivity(update, createdAt);
    } else if (isGrokVendorTaskUpdate(update.update)) {
      this.upsertVendorTaskActivity(update, createdAt);
    } else if (kind === "state_update") {
      this.applyV2StateUpdate(update, createdAt);
    } else if (kind === "tool_call_content_chunk") {
      this.applyV2ToolCallContentChunk(update, createdAt);
    } else if (kind === "plan_update" || kind === "plan_removed") {
      this.endActiveModelResponse(createdAt);
      this.removeCurrentAgentWaitingActivity();
      this.applyV2PlanUpdate(update, createdAt);
    } else if (kind === "terminal_update" || kind === "terminal_output_chunk") {
      this.removeCurrentAgentWaitingActivity();
      this.applyV2TerminalUpdate(update, createdAt);
    } else if (
      kind === "subagent_spawned"
      || kind === "subagent_progress"
      || kind === "subagent_finished"
    ) {
      this.removeCurrentAgentWaitingActivity();
      this.upsertSubAgentActivity(update, kind, createdAt);
    } else if (kind === "turn_completed" || kind === "turn_finished") {
      // Some agents persist a durable replay terminal before the live
      // session/prompt request resolves. The client defers the live idle
      // transition until prompt resolution so queued work cannot overlap.
      if (!update.deferTurnCompletion) {
        const reason = update.update.stopReason ?? update.update.stop_reason;
        const promptId = update.update.prompt_id;
        if (this.options.grok && isGrokWakePrompt(promptId) && isGrokWakeFailure(reason)) {
          return this.recordTurnFailed({ sessionId: update.sessionId, turnId: promptId,
            receivedAt: createdAt, error: `Grok native turn ended with ${reason}` });
        }
        this.recordTurnFinished(
          undefined,
          createdAt,
          reason === "cancelled" ? "interrupted" : "completed",
        );
      }
    } else if (readAcpTopicTitle(update.update)) {
      // Topic updates are thread metadata, not transcript entries.
    } else {
      const toolCallId = readAcpToolCallId(update.update);
      // A tool_call is the semantic boundary between assistant messages.
      // Updates for that known call may arrive while the provider is already
      // streaming the next message, so only those preserve the active bubble.
      // A standalone tool_call_update remains a boundary for providers that
      // use it as their only notification for a tool invocation.
      const updatesKnownToolCall =
        kind === "tool_call_update"
        && toolCallId !== undefined
        && this.knownToolCallIds.has(toolCallId);
      if (
        toolCallId
        && (kind === "tool_call" || kind === "tool_call_update")
      ) {
        this.knownToolCallIds.add(toolCallId);
      }
      // Each branch below ends the active assistant bubble only if that update
      // really is a message boundary. Doing it up front instead would also end
      // it for kinds we failed to classify, and not recognizing a kind says
      // nothing about whether the assistant finished speaking.
      if (kind === "plan") {
        this.endActiveModelResponse(createdAt);
        this.removeCurrentAgentWaitingActivity();
        this.upsertPlan(update, createdAt);
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        if (!updatesKnownToolCall) {
          this.endActiveModelResponse(createdAt);
        }
        this.removeCurrentAgentWaitingActivity();
        this.upsertToolActivity(update, kind, createdAt, toolCallId);
        // Grok's exit_plan_mode call ends a plan turn: its plan is shown as a
        // proposed plan the operator approves or revises by replying.
        const exitPlan = this.grokExitPlan.observe(update.update, toolCallId);
        if (exitPlan) {
          this.upsertEntry({
            type: "plan",
            id: `grok-exit-plan:${update.sessionId}:${toolCallId}`,
            createdAt,
            markdown: exitPlan,
            steps: [],
          });
        }
      } else if (kind === "file" || kind === "terminal") {
        this.endActiveModelResponse(createdAt);
        this.removeCurrentAgentWaitingActivity();
        this.upsertToolActivity(update, kind, createdAt, toolCallId);
      } else if (kind === "turn_started") {
        this.endActiveModelResponse(createdAt);
        this.knownToolCallIds.clear();
        this.status = "active";
      } else if (kind === "pwragent_turn_failed") {
        this.recordTurnFailed({
          sessionId: update.sessionId,
          turnId: readString(update.update, "turnId") ?? buildPendingTurnId(update.sessionId),
          error: readString(update.update, "error") ?? "Turn failed.",
          errorCode: readNumber(update.update, "errorCode") ?? readString(update.update, "errorCode"),
          httpStatusCode: readNumber(update.update, "httpStatusCode"),
          receivedAt: createdAt,
        });
      } else if (kind === "pwragent_user_prompt") {
        this.recordUserPrompt({
          sessionId: update.sessionId,
          ...readRecordedAcpPrompt(update.update),
          turnId: readString(update.update, "turnId") ?? buildPendingTurnId(update.sessionId),
          receivedAt: createdAt,
          waitingForAgent: readBoolean(update.update, "waitingForAgent"),
        });
      } else if (kind === "pwragent_steered_user_prompt") {
        const turnId = readString(update.update, "turnId") ?? this.currentTurnId;
        this.recordSteeredUserPrompt({
          sessionId: update.sessionId,
          messageId:
            readString(update.update, "messageId")
            ?? `user:${turnId ?? update.sessionId}:steer:${createdAt}:${this.generatedMessageSequence++}`,
          prompt: readString(update.update, "prompt") ?? "",
          parts: readMessageParts(update.update),
          ...(turnId ? { turnId } : {}),
          receivedAt: createdAt,
        });
      } else if (kind === "pwragent_antigravity_prompt_identity" || kind === "pwragent_prompt_attachments"
        || kind === ACP_SYNTHETIC_ARCHIVE_POSITIONS) {
        // Identity and attachment metadata is applied only to matching provider replay rows.
      } else if (kind === "pwragent_rewind_marker") {
        this.rewindToPromptIndex(
          readNumber(update.update, "targetPromptIndex") ?? -1,
          { missingTarget: "clear" },
        );
      } else {
        // An unrecognized kind is worth a breadcrumb — it is how new protocol
        // traffic gets spotted — but it must not be destructive. The bubble
        // stays open, so later chunks append to the existing (earlier) message
        // entry and this activity naturally sorts after the finished message
        // rather than through the middle of it.
        //
        // This trades one failure for a better one. If an unrecognized kind
        // really was a boundary — a provider naming its tool call something we
        // do not enumerate — the text after it merges into the earlier bubble
        // instead of starting a new one. A reply that reads as one paragraph
        // too many beats a reply torn in half around a placeholder, and the fix
        // is to enumerate the kind above, which this breadcrumb is what surfaces.
        this.removeCurrentAgentWaitingActivity();
        this.upsertActivity(unknownActivity(update, kind, createdAt));
      }
    }

    return this.replay();
  }

  /** Same last error as the ordered replay, without scanning it on every inspection. */
  readLastTurnError() {
    return this.lastErrorIndex === undefined ? undefined : this.entries[this.lastErrorIndex]?.turn?.error;
  }

  // A relayed worker tool can still be running after the parent settles.
  // Inspect existing activities on demand, without tracking a second set.
  hasActiveAntigravityWorker(id: string): boolean {
    const prefix = id + ":";
    return this.entries.some(entry => entry.type === "activity" && entry.status === "in_progress"
      && entry.id.slice(0, prefix.length).toLowerCase() === prefix);
  }

  // Only the owner has both the launch's structured role and the ordered
  // assistant messages. A suggested link still requires local confirmation.
  antigravityLaunchLink(launch: string, role: string): string | undefined {
    if (this.invokeSubAgentRoles.get(launch) !== role) return undefined;
    for (const [id, launchedRole] of this.invokeSubAgentRoles) {
      if (id !== launch && launchedRole === role) return undefined;
    }
    const start = this.typedEntryIndexes.get(`activity:${launch}`);
    if (start === undefined) return undefined;
    let candidate: string | undefined;
    for (let index = start + 1; index < this.entries.length; index++) {
      const entry = this.entries[index]!;
      if (entry.type !== "message" || entry.role !== "assistant") continue;
      for (const match of entry.text.matchAll(/\[([^[\]\n]{1,360})\]\(conversation:\/\/([a-fA-F0-9-]{36})\)/gu)) {
        const id = match[2]!.toLowerCase();
        if (match[1] !== role || !ACP_CHILD_CONVERSATION_ID.test(id)) continue;
        if (candidate && candidate !== id) return undefined;
        candidate = id;
      }
    }
    return candidate;
  }

  replay(): AppServerThreadReplay {
    return {
      entries: this.entries,
      messages: this.messages,
      lastUserMessage: this.lastUserMessageIndex === undefined
        ? undefined : this.messages[this.lastUserMessageIndex]?.text,
      lastAssistantMessage: this.lastAssistantMessageIndex === undefined
        ? undefined : this.messages[this.lastAssistantMessageIndex]?.text,
      pagination: {
        supportsPagination: false,
        hasPreviousPage: false,
      },
      threadStatus: this.status,
      ...(this.latestContextWindow ? { contextWindow: this.latestContextWindow } : {}),
    };
  }

  hasToolActivity(toolCallId: string): boolean {
    return this.typedEntryIndexes.has(`activity:${toolCallId}`);
  }

  overlayClientTerminalSnapshot(toolCallId: string, snapshot: Record<string, unknown>): void {
    const index = this.typedEntryIndexes.get(`activity:${toolCallId}`);
    if (index === undefined) return;
    const entry = this.entries[index];
    if (entry?.type !== "activity") return;
    const [detail, ...otherDetails] = entry.details;
    const rawCommand = readString(snapshot, "command");
    if (detail?.kind !== "command" || !rawCommand) return;
    this._revision += 1;
    const providerCommand = detail.command;
    // A replayed tool can include its own result, even if it used a
    // client terminal during the live turn. Keep those fields when present.
    this.entries[index] = {
      ...entry,
      status: entry.status ?? readToolActivityStatus(snapshot),
      details: [{
        ...detail,
        command: {
          ...providerCommand,
          displayCommand: providerCommand?.rawCommand ? providerCommand.displayCommand : rawCommand,
          rawCommand: providerCommand?.rawCommand ?? rawCommand,
          cwd: providerCommand?.cwd ?? readString(snapshot, "cwd"),
          output: providerCommand?.output ?? readToolOutput(snapshot),
          exitCode: providerCommand?.exitCode ?? readNumber(snapshot, "exitCode"),
        },
      }, ...otherDetails],
    };
  }

  private applyAgentMessageChunk(update: AcpSessionUpdate, createdAt: number): void {
    const text =
      readContentText(update.update, "content") ??
      readString(update.update, "text") ??
      "";
    const imageParts = extractAcpContentImageParts(update.update.content);
    const hasText = Boolean(text)
      && !isModeUpdateMarker(text)
      && (Boolean(this.activeAssistantMessageId) || Boolean(text.trim()));
    if (!hasText && imageParts.length === 0) {
      return;
    }
    this.completeActiveReasoning(createdAt, { keepResponseReasoning: true });
    const id = this.assistantMessageIdForChunk(update);
    this.appendMessageChunk({
      id,
      phase: "final",
      role: "assistant",
      text: hasText ? text : "",
      ...(imageParts.length > 0 ? { parts: imageParts } : {}),
      createdAt,
    });
  }

  /** An echoed Agent instruction block opened in an earlier user chunk. */
  private insideAgentInstructionBlock = false;
  private agentMemoryChunk?: { insideBlock: boolean; pending: string };
  private pendingAgentMemoryChunk?: { update: AcpSessionUpdate; createdAt: number };

  private applyUserMessageChunk(update: AcpSessionUpdate, createdAt: number): void {
    const fallbackAlt = this.pendingUserImageAlt ?? this.pendingUserImageAlts.shift();
    const imagePart = readAcpUserImagePart(update.update.content, fallbackAlt);
    if (imagePart) {
      this.pendingUserImageAlt = undefined;
      if (this.isActiveLocalPromptEcho()) {
        return;
      }
      this.flushProviderPromptText();
      this.attachReplayedUserImagePart(update, createdAt, imagePart);
      return;
    }
    if (fallbackAlt && !this.pendingUserImageAlt) {
      this.pendingUserImageAlts.unshift(fallbackAlt);
    }
    // Older prompts could contain an injected review artifact. The review
    // has its own transcript entry, so keep the artifact out of the echo.
    // The Agent instruction block PwrAgent puts ahead of a prompt is removed
    // the same way: the operator did not type it.
    // An agent may echo the block in several chunks.
    const rawUserText = readAcpUserDisplayText(update.update) ?? "";
    const stripped = stripAcpAgentInstructionChunk(stripManagedReviewContextBlock(
      rawUserText,
    ), this.insideAgentInstructionBlock);
    this.insideAgentInstructionBlock = stripped.insideBlock;
    const memory = stripAgentMemoryChunk(stripped.text, this.agentMemoryChunk, true);
    this.agentMemoryChunk = { insideBlock: memory.insideBlock, pending: memory.pending };
    this.pendingAgentMemoryChunk = memory.pending ? { update, createdAt } : undefined;
    this.appendUserMessageText(update, createdAt, memory.text);
  }

  private isActiveLocalPromptEcho(): boolean {
    return (
      !this.providerPromptReplay
      && Boolean(this.currentTurnId)
      && this.messageIndexes.has(`user:${this.currentTurnId}`)
    );
  }

  private appendUserMessageText(update: AcpSessionUpdate, createdAt: number, text: string): void {
    if (!text) {
      return;
    }
    if (isAcpUserBoilerplateMessage(text)) {
      // Gemini re-emits its <session_context> environment block (date, OS,
      // workspace dir, directory tree) as a user_message_chunk on session/load.
      // ACP agents can also replay synthetic <system-reminder> prompts. These
      // are setup/control text the agent saw, not user-authored turns.
      return;
    }
    if (this.isActiveLocalPromptEcho()) {
      return;
    }
    const extracted = extractAcpSyntheticImageAnnotations(text);
    if (extracted.fileNames.length === 0 && extracted.text !== text) {
      // Only an unnamed image placeholder was removed.
      if (!extracted.text) return;
      text = extracted.text;
    }
    if (extracted.fileNames.length > 0 && !extracted.text) {
      this.flushProviderPromptText();
      const unmatched: string[] = [];
      for (const fileName of extracted.fileNames) {
        if (!this.handleSyntheticImageAnnotationChunk(update, createdAt, fileName)) {
          unmatched.push(fileName);
        }
      }
      if (unmatched.length === 0) {
        return;
      }
      const primaryFileName = unmatched[0]!;
      const id =
        readString(update.update, "messageId") ??
        readString(update.update, "id") ??
        `user:${update.sessionId}:${createdAt}:${this.generatedMessageSequence++}`;
      const providerId = this.providerMessageId(id);
      this.appendMessageChunk({
        id: providerId,
        role: "user",
        text,
        createdAt,
      });
      this.pendingUserImageAlt = primaryFileName;
      if (unmatched.length > 1) {
        this.pendingUserImageAlts.push(...unmatched.slice(1));
      }
      this.pendingSyntheticImageAnnotation = { messageId: providerId, fileName: primaryFileName };
      return;
    }
    if (extracted.fileNames.length > 0 && extracted.text) {
      this.pendingUserImageAlt = undefined;
      this.pendingUserImageAlts = [];
      this.pendingSyntheticImageAnnotation = undefined;
      this.appendUserTextBody(update, createdAt, extracted.text);
      this.flushProviderPromptText();
      for (const fileName of extracted.fileNames) {
        if (!this.handleSyntheticImageAnnotationChunk(update, createdAt, fileName)) {
          this.pendingUserImageAlts.push(fileName);
        }
      }
      if (this.pendingUserImageAlts.length > 0) {
        this.pendingUserImageAlt = undefined;
      }
      return;
    }
    this.pendingUserImageAlt = undefined;
    this.pendingUserImageAlts = [];
    this.pendingSyntheticImageAnnotation = undefined;
    this.appendUserTextBody(update, createdAt, text);
  }

  private appendUserTextBody(update: AcpSessionUpdate, createdAt: number, text: string): void {
    const replay = this.providerPromptReplay;
    if (replay) {
      if (replay.useLocalTimestamps && readAcpUpdateTimestamp(update.update) === undefined) {
        if (replay.pendingText) {
          replay.pendingText.push({ update, createdAt, text });
          return;
        }
        const ambiguousBefore = replay.ambiguousThrough;
        if (this.applyProviderPromptIdentity(update, createdAt, text)) return;
        const triggeredAmbiguous =
          replay.ambiguousThrough !== undefined && replay.ambiguousThrough !== ambiguousBefore;
        if (replay.nextIndex < replay.prompts.length) {
          replay.pendingText = [{ update, createdAt, text, triggeredAmbiguous }];
          return;
        }
      } else {
        this.flushProviderPromptText();
        if (this.foldConsecutiveUserTextChunk(text)) return;
        if (this.applyProviderPromptIdentity(update, createdAt, text)) return;
      }
      this.finishProviderTurnBeforeUnboundPrompt(update, createdAt);
    }
    this.appendUnboundUserText(update, createdAt, text);
  }

  // Hash a run of unmatched blocks once, when native replay moves on.
  private flushProviderPromptText(): void {
    const replay = this.providerPromptReplay;
    const pending = replay?.pendingText;
    if (!pending) return;
    replay.pendingText = undefined;
    const { update, createdAt } = pending[0]!;
    let joinedText: string | undefined;
    let joinedDigest: string | undefined;
    if (pending.length > 1) {
      joinedText = pending.map(({ text }) => text).join("\n");
      joinedDigest = acpReplayPromptTextDigest(joinedText);
      if (replay.indexesByDigest.has(joinedDigest)) {
        // Single combined call: runs strict (including ambiguity detection)
        // before local/distant resync so an ambiguous joined prompt never
        // evaluates twice and falsely binds on the first echo.
        const ambiguousBefore = replay.ambiguousThrough;
        if (this.applyProviderPromptIdentity(update, createdAt, joinedText, { allowResync: true, digest: joinedDigest })) {
          return;
        }
        if (replay.ambiguousThrough !== undefined && replay.ambiguousThrough !== ambiguousBefore) {
          this.finishProviderTurnBeforeUnboundPrompt(update, createdAt);
          for (const block of pending) {
            this.appendUnboundUserText(block.update, block.createdAt, block.text);
          }
          return;
        }
      }
    }
    if (pending.length === 1 && pending[0]!.triggeredAmbiguous) {
      this.finishProviderTurnBeforeUnboundPrompt(update, createdAt);
      this.appendUnboundUserText(update, createdAt, pending[0]!.text);
      return;
    }
    let pos = 0;
    let matchedAny = false;
    while (pos < pending.length) {
      const block = pending[pos]!;
      const blockDigest = acpReplayPromptTextDigest(block.text);
      const blockInRollout = replay.indexesByDigest.has(blockDigest);
      // `appendUserTextBody` already ran strict matching on `pending[0]`;
      // only run strict single matching for subsequent blocks in the run.
      let blockTriggeredAmbiguous = pos === 0 && Boolean(block.triggeredAmbiguous);
      if (pos > 0 && blockInRollout) {
        const ambiguousBefore = replay.ambiguousThrough;
        if (this.applyProviderPromptIdentity(block.update, block.createdAt, block.text, { digest: blockDigest })) {
          matchedAny = true;
          pos += 1;
          continue;
        }
        blockTriggeredAmbiguous =
          replay.ambiguousThrough !== undefined && replay.ambiguousThrough !== ambiguousBefore;
      }
      let joinedEnd = -1;
      const maxEnd = Math.min(pending.length - 1, pos + MAX_ACP_UNTIMESTAMPED_PENDING_JOIN_BLOCKS - 1);
      if (maxEnd > pos) {
        // Hash each candidate multi-block slice at most once across strict and resync passes.
        const candidates: Array<{ end: number; text: string; digest: string; ambiguous?: boolean }> = [];
        let sliceText = block.text;
        for (let end = pos + 1; end <= maxEnd; end += 1) {
          sliceText = `${sliceText}\n${pending[end]!.text}`;
          const sliceDigest = acpReplayPromptTextDigest(sliceText);
          if (replay.indexesByDigest.has(sliceDigest)) {
            candidates.push({ end, text: sliceText, digest: sliceDigest });
          }
        }
        for (const candidate of candidates) {
          const ambiguousBefore = replay.ambiguousThrough;
          if (this.applyProviderPromptIdentity(block.update, block.createdAt, candidate.text, { digest: candidate.digest })) {
            joinedEnd = candidate.end;
            break;
          }
          if (replay.ambiguousThrough !== undefined && replay.ambiguousThrough !== ambiguousBefore) {
            candidate.ambiguous = true;
          }
        }
        if (joinedEnd === -1) {
          for (const candidate of candidates) {
            if (candidate.ambiguous) continue;
            if (this.applyProviderPromptIdentity(block.update, block.createdAt, candidate.text, { resyncOnly: true, digest: candidate.digest })) {
              joinedEnd = candidate.end;
              break;
            }
          }
        }
      }
      if (joinedEnd !== -1) {
        matchedAny = true;
        pos = joinedEnd + 1;
        continue;
      }
      if (
        blockInRollout
        && !blockTriggeredAmbiguous
        && this.applyProviderPromptIdentity(block.update, block.createdAt, block.text, { resyncOnly: true, digest: blockDigest })
      ) {
        matchedAny = true;
        pos += 1;
        continue;
      }
      replay.pendingResyncDigest = blockInRollout && !blockTriggeredAmbiguous ? blockDigest : undefined;
      this.finishProviderTurnBeforeUnboundPrompt(block.update, block.createdAt);
      this.appendUnboundUserText(block.update, block.createdAt, block.text);
      pos += 1;
    }
    if (!matchedAny && joinedDigest !== undefined && replay.pendingResyncDigest === undefined && replay.indexesByDigest.has(joinedDigest)) {
      replay.pendingResyncDigest = joinedDigest;
    }
  }

  private finishProviderTurnBeforeUnboundPrompt(update: AcpSessionUpdate, createdAt: number): void {
    const replay = this.providerPromptReplay!;
    if (!isAcpInterjectionUpdate(update.update)) {
      this.knownToolCallIds.clear();
      if (this.currentTurnId) this.recordTurnFinished(this.currentTurnId, replay.localPromptAt ?? createdAt);
    }
    replay.localPromptAt = undefined;
  }

  private appendUnboundUserText(update: AcpSessionUpdate, createdAt: number, text: string): void {
    const lastEntry = this.entries[this.entries.length - 1];
    const lastUserMessage = this.lastUserMessageIndex === undefined
      ? undefined : this.messages[this.lastUserMessageIndex];
    if (lastUserMessage?.text.trim() === text.trim()
      && lastEntry?.type === "message"
      && lastEntry.id === lastUserMessage.id
      && (!this.providerPromptReplay || lastUserMessage.createdAt === createdAt)) {
      return;
    }
    const attachmentParts = this.consumeUnnamedAttachmentReplayPartsForText(text);
    const id =
      readString(update.update, "messageId") ??
      readString(update.update, "id") ??
      `user:${update.sessionId}:${createdAt}:${this.generatedMessageSequence++}`;
    const providerId = this.providerMessageId(id);
    const parts = attachmentParts?.length
      ? [{ type: "text" as const, text }, ...attachmentParts]
      : undefined;
    this.appendMessageChunk({
      id: providerId,
      role: "user",
      text,
      ...(parts ? { parts } : {}),
      createdAt,
    });
    if (attachmentParts?.length) {
      this.recordOverlayImageParts(providerId, attachmentParts);
    }
  }

  /**
   * Some ACP prompts send multiple consecutive text blocks which providers
   * replay as separate `user_message_chunk` notifications with no message ID.
   * When combining the new chunk with the immediately preceding user message
   * matches a pending prompt digest in `providerPromptReplay`, fold it back
   * into that message so prompt identity and image attachment matching succeed.
   */
  private foldConsecutiveUserTextChunk(text: string): boolean {
    const replay = this.providerPromptReplay!;
    const lastEntry = this.entries[this.entries.length - 1];
    if (lastEntry?.type !== "message" || lastEntry.role !== "user" || !lastEntry.text) return false;
    const combinedText = `${lastEntry.text}\n${text}`;
    const combinedDigest = acpReplayPromptTextDigest(combinedText);
    const startIndex = Math.min(replay.nextIndex, replay.attachmentNextIndex);
    const matchingIndexes = replay.indexesByDigest.get(combinedDigest);
    if (!matchingIndexes || matchingIndexes[matchingIndexes.length - 1]! < startIndex) {
      return false;
    }
    const messageIndex = this.messageIndexes.get(lastEntry.id);
    const existingMessage = messageIndex !== undefined ? this.messages[messageIndex] : undefined;
    if (!existingMessage) {
      return false;
    }
    existingMessage.text = combinedText;
    lastEntry.text = combinedText;
    if (existingMessage.parts?.length) {
      const updatedParts = existingMessage.parts.map((part, idx) =>
        idx === 0 && part.type === "text" ? { type: "text" as const, text: combinedText } : part,
      );
      existingMessage.parts = updatedParts;
      lastEntry.parts = updatedParts;
    }
    const unnamedAttachments = this.consumeUnnamedAttachmentReplayPartsForText(combinedText);
    if (unnamedAttachments?.length) {
      this.attachPartsToUserMessage(lastEntry.id, unnamedAttachments);
    }
    return true;
  }

  private handleSyntheticImageAnnotationChunk(
    update: AcpSessionUpdate,
    createdAt: number,
    fileName: string,
  ): boolean {
    const lastEntry = this.entries[this.entries.length - 1];
    if (lastEntry?.type === "message" && lastEntry.role === "user") {
      const matchingImageCount = (lastEntry.parts ?? []).filter(
        (part) => part.type === "image" && (!part.alt || part.alt === fileName),
      ).length;
      const key = `${lastEntry.id}\0${fileName}`;
      const alreadyMatched = this.matchedImageAnnotations.get(key) ?? 0;
      if (matchingImageCount > alreadyMatched) {
        this.matchedImageAnnotations.set(key, alreadyMatched + 1);
        this.pendingUserImageAlt = fileName;
        this.pendingSyntheticImageAnnotation = undefined;
        return true;
      }
      // If the previous user message is an empty-text image-only message that
      // already consumed its overlay image slots, a new annotation belongs to a
      // subsequent image-only turn rather than appending to the earlier bubble.
      if (lastEntry.text || !this.overlayImageParts.has(lastEntry.id)) {
        const matchedParts = this.consumeAttachmentReplayPartsForUserMessage(lastEntry.text, fileName);
        if (matchedParts?.length) {
          this.attachPartsToUserMessage(lastEntry.id, matchedParts);
          this.matchedImageAnnotations.set(key, alreadyMatched + 1);
          this.pendingUserImageAlt = fileName;
          this.pendingSyntheticImageAnnotation = undefined;
          return true;
        }
      }
    }
    const boundPrompt = this.bindEmptyProviderPrompt(update, createdAt, fileName);
    if (boundPrompt) {
      this.matchedImageAnnotations.set(`${boundPrompt}\0${fileName}`, 1);
      this.pendingUserImageAlt = fileName;
      this.pendingSyntheticImageAnnotation = undefined;
      return true;
    }
    const emptyTextAttachments = this.consumeEmptyTextAttachmentReplayParts(fileName);
    if (emptyTextAttachments?.length) {
      const id =
        readString(update.update, "messageId") ??
        readString(update.update, "id") ??
        `user:${update.sessionId}:${createdAt}:${this.generatedMessageSequence++}`;
      const providerId = this.providerMessageId(id);
      this.knownToolCallIds.clear();
      if (this.currentTurnId) this.recordTurnFinished(this.currentTurnId, createdAt);
      this.upsertMessage({
        id: providerId,
        role: "user",
        text: "",
        parts: emptyTextAttachments,
        createdAt,
      });
      this.recordOverlayImageParts(providerId, emptyTextAttachments);
      this.matchedImageAnnotations.set(`${providerId}\0${fileName}`, 1);
      this.pendingUserImageAlt = fileName;
      this.pendingSyntheticImageAnnotation = undefined;
      return true;
    }
    return false;
  }

  private attachReplayedUserImagePart(
    update: AcpSessionUpdate,
    createdAt: number,
    imagePart: AppServerThreadImagePart,
  ): void {
    const pendingAnnotation = this.pendingSyntheticImageAnnotation;
    this.pendingSyntheticImageAnnotation = undefined;
    if (pendingAnnotation) {
      const annotationEntryIndex = this.typedEntryIndexes.get(`message:${pendingAnnotation.messageId}`);
      const annotationEntry = annotationEntryIndex !== undefined
        ? this.entries[annotationEntryIndex]
        : undefined;
      const previousEntry = annotationEntryIndex !== undefined && annotationEntryIndex > 0
        ? this.entries[annotationEntryIndex - 1]
        : undefined;
      if (annotationEntry?.type === "message" && annotationEntry.role === "user") {
        const normalizedImage: AppServerThreadImagePart = imagePart.alt
          ? imagePart
          : { ...imagePart, alt: pendingAnnotation.fileName };
        if (previousEntry?.type === "message" && previousEntry.role === "user") {
          this.removeUserMessageById(pendingAnnotation.messageId);
          this.appendImagePartToUserMessage(previousEntry.id, normalizedImage);
          return;
        }
        this.upsertMessage({
          id: annotationEntry.id,
          role: "user",
          text: "",
          parts: [normalizedImage],
          createdAt: annotationEntry.createdAt ?? createdAt,
        });
        return;
      }
    }
    const lastEntry = this.entries[this.entries.length - 1];
    if (lastEntry?.type === "message" && lastEntry.role === "user") {
      if (imagePart.url.startsWith("data:") && !this.overlayImageParts.has(lastEntry.id)) {
        const localOverlay = this.consumeAttachmentReplayPartsForUserMessage(
          lastEntry.text,
          imagePart.alt,
        );
        if (localOverlay?.length) {
          this.attachPartsToUserMessage(lastEntry.id, localOverlay);
        }
      }
      this.appendImagePartToUserMessage(lastEntry.id, imagePart);
      return;
    }
    const id =
      readString(update.update, "messageId") ??
      readString(update.update, "id") ??
      `user:${update.sessionId}:${createdAt}:${this.generatedMessageSequence++}`;
    const providerId = this.providerMessageId(id);
    const boundPrompt = this.bindEmptyProviderPrompt(update, createdAt, imagePart.alt);
    if (boundPrompt) {
      this.appendImagePartToUserMessage(boundPrompt, imagePart);
      return;
    }
    const emptyTextOverlay = imagePart.url.startsWith("data:")
      ? this.consumeEmptyTextAttachmentReplayParts(imagePart.alt)
      : undefined;
    if (emptyTextOverlay?.length) {
      this.upsertMessage({
        id: providerId,
        role: "user",
        text: "",
        parts: emptyTextOverlay,
        createdAt,
      });
      this.recordOverlayImageParts(providerId, emptyTextOverlay);
      this.appendImagePartToUserMessage(providerId, imagePart);
      return;
    }
    this.upsertMessage({
      id: providerId,
      role: "user",
      text: "",
      parts: [imagePart],
      createdAt,
    });
  }

  private recordOverlayImageParts(
    messageId: string,
    parts: readonly AppServerThreadMessagePart[] | undefined,
  ): void {
    const images = parts?.filter(
      (part): part is AppServerThreadImagePart => part.type === "image",
    );
    if (!images?.length) {
      return;
    }
    const existing = this.overlayImageParts.get(messageId) ?? [];
    this.overlayImageParts.set(messageId, [...existing, ...images]);
  }

  private attachPartsToUserMessage(
    messageId: string,
    attachmentParts: readonly AppServerThreadMessagePart[],
  ): void {
    const messageIndex = this.messageIndexes.get(messageId);
    const entryIndex = this.typedEntryIndexes.get(`message:${messageId}`);
    const existingMessage = messageIndex !== undefined ? this.messages[messageIndex] : undefined;
    const existingEntry = entryIndex !== undefined ? this.entries[entryIndex] : undefined;
    if (!existingMessage || existingEntry?.type !== "message") {
      return;
    }
    const baseParts: AppServerThreadMessagePart[] = existingMessage.parts?.length
      ? [...existingMessage.parts]
      : (existingMessage.text ? [{ type: "text", text: existingMessage.text }] : []);
    const nextParts = [...baseParts, ...attachmentParts];
    existingMessage.parts = nextParts;
    existingEntry.parts = nextParts;
    this.recordOverlayImageParts(messageId, attachmentParts);
  }

  private appendImagePartToUserMessage(
    messageId: string,
    imagePart: AppServerThreadImagePart,
  ): void {
    const messageIndex = this.messageIndexes.get(messageId);
    const entryIndex = this.typedEntryIndexes.get(`message:${messageId}`);
    const existingMessage = messageIndex !== undefined ? this.messages[messageIndex] : undefined;
    const existingEntry = entryIndex !== undefined ? this.entries[entryIndex] : undefined;
    if (!existingMessage || existingEntry?.type !== "message") {
      return;
    }
    const baseParts: AppServerThreadMessagePart[] = existingMessage.parts?.length
      ? [...existingMessage.parts]
      : (existingMessage.text ? [{ type: "text", text: existingMessage.text }] : []);
    if (imagePart.url.startsWith("data:")) {
      // Absorb an incoming provider base64 image block only when this message
      // still has an unconsumed overlay-supplied image part (durable protocol
      // URL or legacy data: URL) for the same filename or unnamed slot.
      // Distinct provider `data:` images with no overlay remain preserved.
      const overlayImages = this.overlayImageParts.get(messageId) ?? [];
      const overlayMatchingCount = overlayImages.filter(
        (part) => !imagePart.alt || !part.alt || part.alt === imagePart.alt,
      ).length;
      if (overlayMatchingCount > 0) {
        const key = `${messageId}\0${imagePart.alt ?? ""}`;
        const absorbed = this.absorbedProviderImages.get(key) ?? 0;
        if (absorbed < overlayMatchingCount) {
          this.absorbedProviderImages.set(key, absorbed + 1);
          return;
        }
      }
    } else if (baseParts.some((part) => part.type === "image" && part.url === imagePart.url)) {
      return;
    }
    const nextParts = [...baseParts, imagePart];
    existingMessage.parts = nextParts;
    existingEntry.parts = nextParts;
  }

  private removeUserMessageById(messageId: string): void {
    this.entries = this.entries.filter((entry) => !(entry.type === "message" && entry.id === messageId));
    this.messages = this.messages.filter((message) => message.id !== messageId);
    this.rebuildEntryIndexes();
    this.rebuildMessageIndexes();
  }

  /**
   * Advances past matching text-only prompt identities on providers that record
   * every prompt (such as Antigravity), and eagerly attaches only unnamed image
   * attachments that emit no filename-annotation chunk on the wire. Named
   * attachments wait for their matching filename-annotation or image chunk so
   * an earlier text-only turn with the same text cannot steal a later turn's
   * images.
   */
  private consumeUnnamedAttachmentReplayPartsForText(
    text: string,
  ): AppServerThreadMessagePart[] | undefined {
    const replay = this.providerPromptReplay;
    if (!replay || replay.attachmentNextIndex >= replay.prompts.length) {
      return undefined;
    }
    const textDigest = acpReplayPromptTextDigest(text);
    const matchingIndexes = replay.indexesByDigest.get(textDigest);
    if (!matchingIndexes) {
      return undefined;
    }
    const stopIndex = replay.nextAttachmentFrom[replay.attachmentNextIndex]!;
    const matchIndex = firstIndexAtOrAfter(matchingIndexes, replay.attachmentNextIndex);
    if (matchIndex === undefined || matchIndex > stopIndex) {
      return undefined;
    }
    const candidate = replay.prompts[matchIndex]!;
    if (!candidate.attachmentParts?.length) {
      replay.attachmentNextIndex = matchIndex + 1;
      return undefined;
    }
    const allImagesUnnamed =
      candidate.attachmentParts.some((part) => part.type === "image")
      && candidate.attachmentParts.every((part) => part.type !== "image" || !part.alt);
    if (!allImagesUnnamed) {
      return undefined;
    }
    replay.attachmentNextIndex = matchIndex + 1;
    return candidate.attachmentParts;
  }

  private consumeAttachmentReplayPartsForUserMessage(
    text: string,
    fileName?: string,
  ): AppServerThreadMessagePart[] | undefined {
    const replay = this.providerPromptReplay;
    if (!replay) {
      return undefined;
    }
    const textDigest = acpReplayPromptTextDigest(text);
    const matchingIndexes = replay.attachmentIndexesByDigest.get(textDigest);
    if (!matchingIndexes) {
      return undefined;
    }
    let pos = lowerBound(matchingIndexes, replay.attachmentNextIndex);
    for (; pos < matchingIndexes.length; pos += 1) {
      const index = matchingIndexes[pos]!;
      const prompt = replay.prompts[index]!;
      if (!prompt.attachmentParts?.length) {
        continue;
      }
      if (fileName) {
        const matchesFile = prompt.attachmentParts.some(
          (part) =>
            (part.type === "image" && (!part.alt || part.alt === fileName))
            || (part.type === "file" && part.name === fileName),
        );
        if (!matchesFile) {
          continue;
        }
      }
      replay.attachmentNextIndex = index + 1;
      return prompt.attachmentParts;
    }
    return undefined;
  }

  private bindEmptyProviderPrompt(
    update: AcpSessionUpdate,
    createdAt: number,
    fileName: string | undefined,
  ): string | undefined {
    const replay = this.providerPromptReplay;
    if (!replay?.useLocalTimestamps || readAcpUpdateTimestamp(update.update) !== undefined) return undefined;
    const matchesAttachment = (prompt: AcpReplayPromptIdentity) => Boolean(
      prompt.attachmentParts?.some((part) =>
        (part.type === "image" && (!fileName || !part.alt || part.alt === fileName))
        || (part.type === "file" && part.name === fileName)),
    );
    const index = this.findUntimestampedPrompt(acpReplayPromptTextDigest(""), {
      allowResync: true,
      predicate: matchesAttachment,
    });
    if (index === undefined) return undefined;
    const prompt = replay.prompts[index]!;
    this.bindProviderPrompt(update.sessionId, createdAt, "", index, true);
    return prompt.steerMessageId ?? `user:${prompt.turnId}`;
  }

  private consumeEmptyTextAttachmentReplayParts(
    fileName?: string,
  ): AppServerThreadMessagePart[] | undefined {
    const replay = this.providerPromptReplay;
    if (!replay) {
      return undefined;
    }
    const emptyDigest = acpReplayPromptTextDigest("");
    const matchingIndexes = replay.attachmentIndexesByDigest.get(emptyDigest);
    if (!matchingIndexes) {
      return undefined;
    }
    let pos = lowerBound(matchingIndexes, replay.attachmentNextIndex);
    for (; pos < matchingIndexes.length; pos += 1) {
      const index = matchingIndexes[pos]!;
      const prompt = replay.prompts[index]!;
      if (!prompt.attachmentParts?.length) {
        continue;
      }
      if (fileName) {
        const matchesFile = prompt.attachmentParts.some(
          (part) =>
            (part.type === "image" && (!part.alt || part.alt === fileName))
            || (part.type === "file" && part.name === fileName),
        );
        if (!matchesFile) {
          continue;
        }
      }
      replay.attachmentNextIndex = index + 1;
      return prompt.attachmentParts;
    }
    return undefined;
  }

  private applyProviderPromptIdentity(
    update: AcpSessionUpdate,
    createdAt: number,
    text: string,
    options?: { allowResync?: boolean; resyncOnly?: boolean; digest?: string },
  ): boolean {
    const replay = this.providerPromptReplay;
    const timestamped = readAcpUpdateTimestamp(update.update) !== undefined;
    if (!replay) return false;
    const useLocalTimestamp = !timestamped && replay.useLocalTimestamps;
    if (!timestamped && !useLocalTimestamp && !this.options.workspaceSessionId) return false;
    const isInterjection = isAcpInterjectionUpdate(update.update);
    const textDigest = options?.digest ?? acpReplayPromptTextDigest(text);
    if (useLocalTimestamp) {
      const index = this.findUntimestampedPrompt(textDigest, options);
      if (index === undefined) return false;
      this.bindProviderPrompt(update.sessionId, createdAt, text, index, true);
      return true;
    }
    // The same host timestamps both streams. Allow for dispatch/receipt and
    // timestamp rounding, and consume each matching occurrence in wire order.
    const timestampSlopMs = 1_000;
    while (timestamped && replay.nextIndex < replay.prompts.length
      && replay.prompts[replay.nextIndex]!.receivedAt < createdAt - timestampSlopMs
      && !(replay.prompts[replay.nextIndex]!.steerMessageId
        && replay.prompts[replay.nextIndex]!.turnId === this.currentTurnId)) {
      replay.nextIndex += 1;
    }
    let matchIndex = -1;
    for (let index = replay.nextIndex; index < replay.prompts.length; index += 1) {
      const prompt = replay.prompts[index]!;
      if (timestamped && prompt.receivedAt > createdAt + timestampSlopMs) break;
      if (prompt.steerMessageId && prompt.turnId !== this.currentTurnId) continue;
      // Grok queues `_x.ai/interject` when sent but replays it with the
      // consumption timestamp after model call #1 finishes, which can be many
      // seconds later. Match active-turn queued steers by digest without the
      // 1s timestamp cap.
      const ignoreTimestampWindow =
        isInterjection
        && Boolean(prompt.steerMessageId)
        && prompt.turnId === this.currentTurnId;
      const distance = Math.abs(prompt.receivedAt - createdAt);
      if ((timestamped && !ignoreTimestampWindow && distance > timestampSlopMs) || prompt.textDigest !== textDigest) continue;
      // Consume matching occurrences in wire order. Choosing the smallest
      // timestamp delta instead can jump from an earlier turn to a later turn
      // with identical text when session/load stamps chunks with reload time.
      matchIndex = index;
      break;
    }
    if (matchIndex === -1) return false;
    const identity = replay.prompts[matchIndex]!;
    replay.nextIndex = matchIndex + 1;
    if (!replay.useLocalTimestamps && !this.options.workspaceSessionId && !replay.steeredTurns.has(identity.turnId)) return false;
    this.bindProviderPrompt(update.sessionId, timestamped ? createdAt : identity.receivedAt, text, matchIndex, false);
    return true;
  }

  private nextUnrejectedPromptIndex(fromIndex: number): number {
    const replay = this.providerPromptReplay!;
    let index = Math.min(fromIndex, replay.prompts.length);
    while (index < replay.prompts.length) {
      index = replay.nextUnrejectedPromptFrom[index]!;
      if (index < replay.prompts.length && replay.matchedPrompts[index] === 1) {
        index += 1;
        continue;
      }
      break;
    }
    return index;
  }

  private isUntimestampedPromptEligible(
    index: number,
    allowReorderedSteer: boolean,
    predicate?: (prompt: AcpReplayPromptIdentity) => boolean,
  ): boolean {
    const replay = this.providerPromptReplay!;
    if (replay.matchedPrompts[index] === 1) return false;
    const identity = replay.prompts[index]!;
    if (predicate && !predicate(identity)) return false;
    if (!identity.steerMessageId || identity.turnId === this.currentTurnId) return true;
    if (!allowReorderedSteer) return false;
    // Allow a steer replayed ahead of its own turn's root prompt (for example,
    // an Antigravity turn that errored right after a steer) while that root
    // prompt is still unmatched nearby.
    const scanFloor = Math.max(replay.nextIndex, index - 32);
    for (let rootIndex = index - 1; rootIndex >= scanFloor; rootIndex -= 1) {
      if (replay.matchedPrompts[rootIndex] === 1) continue;
      const root = replay.prompts[rootIndex]!;
      if (!root.steerMessageId && root.turnId === identity.turnId) return true;
    }
    return false;
  }

  private nextEligibleDigestBucket(
    indexes: readonly number[],
    fromIndex: number,
    maxIndex: number,
    allowReorderedSteer: boolean,
    predicate?: (prompt: AcpReplayPromptIdentity) => boolean,
  ): number | undefined {
    for (let bucketIndex = lowerBound(indexes, fromIndex); bucketIndex < indexes.length; bucketIndex += 1) {
      const candidateIndex = indexes[bucketIndex]!;
      if (candidateIndex > maxIndex) {
        return undefined;
      }
      if (this.isUntimestampedPromptEligible(candidateIndex, allowReorderedSteer, predicate)) {
        return bucketIndex;
      }
    }
    return undefined;
  }

  private findConfirmedDistantResyncIndex(
    indexes: readonly number[],
    searchFrom: number,
    predicate?: (prompt: AcpReplayPromptIdentity) => boolean,
  ): { currIdx: number; prevIdx: number } | undefined {
    const replay = this.providerPromptReplay!;
    const prevDigest = replay.pendingResyncDigest;
    if (!prevDigest) return undefined;
    const prevIndexes = replay.indexesByDigest.get(prevDigest);
    if (!prevIndexes) return undefined;
    let prevPos = lowerBound(prevIndexes, searchFrom);
    let currPos = lowerBound(indexes, searchFrom);
    let steps = 0;
    while (
      prevPos < prevIndexes.length
      && currPos < indexes.length
      && steps < MAX_ACP_UNTIMESTAMPED_DISTANT_PAIR_STEPS
    ) {
      steps += 1;
      const prevIdx = prevIndexes[prevPos]!;
      if (replay.matchedPrompts[prevIdx] === 1) {
        prevPos += 1;
        continue;
      }
      const currIdx = indexes[currPos]!;
      if (!this.isUntimestampedPromptEligible(currIdx, true, predicate)) {
        currPos += 1;
        continue;
      }
      if (currIdx > prevIdx && currIdx - prevIdx <= MAX_ACP_UNTIMESTAMPED_LOCAL_RESYNC_SKIP + 1) {
        return { currIdx, prevIdx };
      }
      if (prevIdx > currIdx && prevIdx - currIdx <= MAX_ACP_UNTIMESTAMPED_REORDER_LAG) {
        return { currIdx, prevIdx };
      }
      if (prevIdx < currIdx) {
        prevPos += 1;
      } else {
        currPos += 1;
      }
    }
    return undefined;
  }

  private findUntimestampedPrompt(
    digest: string,
    options?: {
      allowResync?: boolean;
      resyncOnly?: boolean;
      predicate?: (prompt: AcpReplayPromptIdentity) => boolean;
    },
  ): number | undefined {
    const replay = this.providerPromptReplay!;
    const indexes = replay.indexesByDigest.get(digest);
    if (!indexes) return undefined;
    const resyncOnly = options?.resyncOnly === true;
    const allowResync = resyncOnly || options?.allowResync === true;
    const predicate = options?.predicate;
    let searchFrom = replay.nextIndex;
    let boundary = this.nextUnrejectedPromptIndex(searchFrom);
    if (resyncOnly) {
      // Strict matching already ran for this text. If an earlier echo left an
      // unresolved failed/retry ambiguity at `boundary`, search past it so a
      // later prompt can still resynchronize even if `boundary + 1` was omitted.
      if (replay.ambiguousThrough === boundary) {
        searchFrom = boundary + 1;
        boundary = this.nextUnrejectedPromptIndex(searchFrom);
      }
    } else {
      let bucketIndex = this.nextEligibleDigestBucket(indexes, searchFrom, boundary, false, predicate);
      let index = bucketIndex === undefined ? undefined : indexes[bucketIndex];
      // One echo can be ambiguous between a failed prompt and its retry. Only
      // pass that boundary when a following echo matches a later prompt.
      if (index === undefined && replay.ambiguousThrough === boundary) {
        searchFrom = boundary + 1;
        boundary = this.nextUnrejectedPromptIndex(searchFrom);
        bucketIndex = this.nextEligibleDigestBucket(indexes, searchFrom, boundary, false, predicate);
        index = bucketIndex === undefined ? undefined : indexes[bucketIndex];
      }
      if (index !== undefined) {
        if (index < boundary) {
          const nextBucket = this.nextEligibleDigestBucket(indexes, index + 1, boundary, false, predicate);
          if (nextBucket !== undefined) {
            if (replay.ambiguousThrough !== boundary || indexes[nextBucket] !== boundary) {
              replay.ambiguousThrough = boundary;
              return undefined;
            }
            index = boundary;
          }
        }
        return index;
      }
      if (!allowResync || replay.ambiguousThrough === boundary) return undefined;
    }
    // Allow local resynchronization across swapped prompt/steer pairs or a
    // short run of provider-omitted prompts without letting a single far-future
    // duplicate skip intervening turns.
    let localLimit = Math.max(boundary, replay.lastMatchedIndex ?? -1);
    for (
      let skipped = 0;
      skipped < MAX_ACP_UNTIMESTAMPED_LOCAL_RESYNC_SKIP && localLimit < replay.prompts.length;
      skipped += 1
    ) {
      localLimit = this.nextUnrejectedPromptIndex(localLimit + 1);
    }
    const localBucket = this.nextEligibleDigestBucket(indexes, searchFrom, localLimit, true, predicate);
    if (localBucket !== undefined) {
      return indexes[localBucket];
    }
    // Larger gaps (e.g., server-side history truncation) resync once two
    // consecutive prompts agree on a later position in the rollout.
    const confirmed = this.findConfirmedDistantResyncIndex(indexes, searchFrom, predicate);
    if (confirmed !== undefined) {
      if (confirmed.prevIdx > confirmed.currIdx) {
        replay.matchedPrompts[confirmed.prevIdx] = 1;
        replay.nextIndex = Math.max(replay.nextIndex, confirmed.currIdx);
      } else {
        // Keep any unmatched prompt between prevIdx and currIdx (such as a
        // root prompt whose reordered steer confirmed the resync) eligible
        // within bindProviderPrompt's reorder lag.
        replay.nextIndex = Math.max(replay.nextIndex, confirmed.prevIdx + 1);
      }
      return confirmed.currIdx;
    }
    return undefined;
  }

  private bindProviderPrompt(sessionId: string, createdAt: number, text: string, matchIndex: number, useLocalTimestamp: boolean): void {
    const replay = this.providerPromptReplay!;
    const identity = replay.prompts[matchIndex]!;
    replay.matchedPrompts[matchIndex] = 1;
    const resolvedAmbiguous = replay.ambiguousThrough;
    replay.ambiguousThrough = undefined;
    replay.pendingResyncDigest = undefined;
    if (useLocalTimestamp) {
      replay.lastMatchedIndex = Math.max(replay.lastMatchedIndex ?? -1, matchIndex);
      replay.lastMatchedPromptAt = identity.receivedAt;
      while (replay.nextIndex < replay.prompts.length) {
        if (replay.matchedPrompts[replay.nextIndex] === 1) {
          replay.nextIndex += 1;
          continue;
        }
        const behindMatch = replay.nextIndex < matchIndex;
        if (
          behindMatch
          && (replay.rejectedPrompts[replay.nextIndex] === 1
            || (resolvedAmbiguous !== undefined && replay.nextIndex <= resolvedAmbiguous)
            || matchIndex - replay.nextIndex > MAX_ACP_UNTIMESTAMPED_REORDER_LAG)
        ) {
          replay.nextIndex += 1;
          continue;
        }
        break;
      }
      if (replay.nextIndex > replay.attachmentNextIndex) {
        replay.attachmentNextIndex = replay.nextIndex;
      }
    } else if (matchIndex >= replay.nextIndex) {
      replay.nextIndex = matchIndex + 1;
      if (matchIndex >= replay.attachmentNextIndex) {
        replay.attachmentNextIndex = matchIndex + 1;
      }
    } else if (matchIndex >= replay.attachmentNextIndex) {
      replay.attachmentNextIndex = matchIndex + 1;
    }
    const parts = (replay.useLocalTimestamps ? identity.recordedParts : undefined)
      ?? (identity.attachmentParts?.length
        ? [...(text ? [{ type: "text" as const, text }] : []), ...identity.attachmentParts]
        : undefined);
    const params = {
      sessionId,
      prompt: text,
      ...(parts ? { parts } : {}),
      turnId: identity.turnId,
      receivedAt: useLocalTimestamp ? identity.receivedAt : createdAt,
    };
    if (identity.steerMessageId) {
      if (this.currentTurnId !== identity.turnId) {
        if (this.currentTurnId) {
          this.recordTurnFinished(this.currentTurnId, replay.localPromptAt ?? createdAt);
        }
        this.beginTurn(identity.turnId, params.receivedAt);
      }
      this.recordSteeredUserPrompt({ ...params, messageId: identity.steerMessageId });
      this.recordOverlayImageParts(identity.steerMessageId, identity.attachmentParts);
    } else {
      if (this.currentTurnId && this.currentTurnId !== identity.turnId) {
        this.recordTurnFinished(this.currentTurnId, replay.localPromptAt ?? createdAt);
      }
      if (this.currentTurnId === identity.turnId && !this.messageIndexes.has(`user:${identity.turnId}`)) {
        // The turn's steer arrived ahead of its root prompt during replay;
        // record the root user message without resetting assistant numbering.
        const normalizedPrompt = normalizeUserPrompt(params.prompt, params.parts);
        this.endActiveModelResponse(params.receivedAt);
        this.currentTurnStartedAt = Math.min(
          this.currentTurnStartedAt ?? params.receivedAt,
          params.receivedAt,
        );
        this.upsertMessage({
          id: `user:${identity.turnId}`,
          role: "user",
          text: normalizedPrompt.text,
          ...(normalizedPrompt.parts?.length ? { parts: normalizedPrompt.parts } : {}),
          createdAt: params.receivedAt,
        });
        this.status = "active";
      } else {
        this.recordUserPrompt(params);
      }
      this.recordOverlayImageParts(`user:${identity.turnId}`, identity.attachmentParts);
    }
    replay.localPromptAt = useLocalTimestamp ? identity.receivedAt : undefined;
  }

  private applyAgentThoughtChunk(update: AcpSessionUpdate, createdAt: number): void {
    const text =
      readContentText(update.update, "content") ??
      readString(update.update, "text") ??
      "";
    const explicitId =
      readString(update.update, "messageId") ??
      readString(update.update, "message_id");
    const scopedExplicitId = explicitId
      ? this.providerMessageId(`reasoning:${explicitId}`)
      : undefined;
    const targetId = scopedExplicitId ?? this.currentResponseReasoningId;
    if (!text || (!targetId && !text.trim())) {
      return;
    }

    let id = targetId;
    if (!id) {
      id = this.providerMessageId(
        this.currentTurnId
          ? `reasoning:${this.currentTurnId}:${this.reasoningSequence++}`
          : `reasoning:${update.sessionId}:${this.sessionReasoningSequence++}`,
      );
    } else if (scopedExplicitId && scopedExplicitId !== this.currentResponseReasoningId) {
      this.completeActiveReasoning(createdAt, { keepResponseReasoning: false });
      id = scopedExplicitId;
    }
    this.currentResponseReasoningId = id;
    this.activeReasoningId = id;

    const existingIndex = this.typedEntryIndexes.get(`reasoning:${id}`);
    const existing =
      this.activeReasoningEntry?.id === id
        ? this.activeReasoningEntry
        : existingIndex === undefined
          ? undefined
          : this.entries[existingIndex];
    if (existing?.type === "reasoning" && existingIndex !== undefined) {
      const reopened = existing.status === "completed";
      const content = [...existing.content];
      let contentIndex: number;
      let delta: string;
      if (this.activeReasoningChunkBoundary && text.trim().length > 0 && content.length > 0) {
        this.activeReasoningChunkBoundary = false;
        delta = text.trimStart();
        contentIndex = content.length;
        content.push(delta);
      } else {
        contentIndex = Math.max(0, content.length - 1);
        const previousPart = content[contentIndex] ?? "";
        const nextPart = appendAcpTranscriptChunk(previousPart, text, "commentary");
        delta = nextPart.slice(previousPart.length);
        content[contentIndex] = nextPart;
      }
      const updated: AppServerThreadReasoningEntry = {
        ...existing,
        status: "in_progress",
        completedAt: undefined,
        durationMs: undefined,
        content,
      };
      this.entries[existingIndex] = updated;
      this.activeReasoningEntry = updated;
      this.lastAppliedReasoningDelta = {
        itemId: id,
        contentIndex,
        delta,
        reopened,
        entry: updated,
      };
      return;
    }

    this.activeReasoningChunkBoundary = false;
    const initialText = text.trimStart();
    const created: AppServerThreadReasoningEntry = this.withCurrentTurn({
      type: "reasoning",
      id,
      createdAt,
      status: "in_progress",
      summary: [],
      content: [initialText],
    });
    const activeAssistantIndex = this.activeAssistantMessageId
      ? this.typedEntryIndexes.get(`message:${this.activeAssistantMessageId}`)
      : undefined;
    if (activeAssistantIndex !== undefined) {
      // A mid-response thought that begins after assistant text already opened
      // belongs to that same response without splitting or trailing the answer.
      this.insertEntry(activeAssistantIndex, created);
    } else {
      this.appendEntry(created);
    }
    this.activeReasoningEntry = created;
    this.lastAppliedReasoningDelta = {
      itemId: id,
      contentIndex: 0,
      delta: initialText,
      reopened: false,
      entry: created,
    };
  }

  /** The live delta stream must use the same message identity as replay. */
  readActiveAssistantMessageId(): string | undefined {
    return this.activeAssistantMessageId;
  }

  /** Read the currently streaming reasoning entry ID, if any. */
  readActiveReasoningId(): string | undefined {
    return this.activeReasoningId;
  }

  /** Read the reasoning delta applied by the most recent `apply()` call. */
  consumeLastReasoningDelta(): AcpSessionReasoningDelta | undefined {
    const delta = this.lastAppliedReasoningDelta;
    this.lastAppliedReasoningDelta = undefined;
    return delta;
  }

  consumeVendorTaskActivity(): AppServerThreadActivityEntry | undefined {
    const activity = this.lastVendorTaskActivity;
    this.lastVendorTaskActivity = undefined;
    return activity;
  }

  /** Read a message entry by its replay id so live completions match replay. */
  readMessageEntry(id: string): AppServerThreadMessageEntry | undefined {
    const entryIndex = this.typedEntryIndexes.get(`message:${id}`);
    const entry = entryIndex === undefined ? undefined : this.entries[entryIndex];
    return entry?.type === "message" ? entry : undefined;
  }

  /** Read a reasoning entry by its replay id so live completions match replay. */
  readReasoningEntry(id: string): AppServerThreadReasoningEntry | undefined {
    const entryIndex = this.typedEntryIndexes.get(`reasoning:${id}`);
    const entry = entryIndex === undefined ? undefined : this.entries[entryIndex];
    return entry?.type === "reasoning" ? entry : undefined;
  }

  private assistantMessageIdForChunk(update: AcpSessionUpdate): string {
    const explicitId =
      readString(update.update, "messageId") ??
      readString(update.update, "message_id");
    if (explicitId) {
      this.activeAssistantMessageId = this.providerMessageId(explicitId);
      return this.activeAssistantMessageId;
    }
    if (!this.activeAssistantMessageId) {
      this.activeAssistantMessageId = this.providerMessageId(
        this.currentTurnId
          ? `assistant:${this.currentTurnId}:${this.assistantMessageSequence++}`
          : `assistant:${update.sessionId}:${this.sessionAssistantMessageSequence++}`,
      );
    }
    return this.activeAssistantMessageId;
  }

  private providerMessageId(id: string): string {
    return this.options.workspaceSessionId
      ? `acp:${encodeURIComponent(this.options.workspaceSessionId)}:${id}`
      : id;
  }

  private completeActiveReasoning(
    completedAt: number,
    options: { keepResponseReasoning: boolean },
  ): void {
    const id = this.activeReasoningId;
    const cached = this.activeReasoningEntry;
    this.activeReasoningId = undefined;
    this.activeReasoningEntry = undefined;
    if (!options.keepResponseReasoning) {
      this.currentResponseReasoningId = undefined;
      this.activeReasoningChunkBoundary = false;
    } else if (this.currentResponseReasoningId) {
      this.activeReasoningChunkBoundary = true;
    }
    if (!id) {
      return;
    }
    const index = this.typedEntryIndexes.get(`reasoning:${id}`);
    const existing =
      cached?.id === id
        ? cached
        : index === undefined
          ? undefined
          : this.entries[index];
    if (existing?.type !== "reasoning" || index === undefined) {
      return;
    }
    if (existing.status === "completed") {
      return;
    }
    const durationMs =
      typeof existing.createdAt === "number" && completedAt >= existing.createdAt
        ? completedAt - existing.createdAt
        : existing.durationMs;
    this.entries[index] = {
      ...existing,
      status: "completed",
      completedAt,
      ...(durationMs !== undefined ? { durationMs } : {}),
    };
  }

  /**
   * Close both the open assistant message bubble and reasoning block at a true
   * model-response or tool/turn boundary (`response_completed`, `streamStartMs`
   * change, tool call, plan, user message, or turn end).
   */
  private endActiveModelResponse(completedAt: number): void {
    this.completeActiveReasoning(completedAt, { keepResponseReasoning: false });
    this.endActiveAssistantMessage();
    this.activeStreamStartMs = undefined;
  }

  /**
   * Close the assistant bubble currently being streamed, so the next text
   * chunk starts a new message entry instead of appending to this one. Call
   * this only for updates that are genuinely a message boundary.
   */
  private endActiveAssistantMessage(): void {
    this.activeAssistantMessageId = undefined;
  }

  private upsertPlan(update: AcpSessionUpdate, createdAt: number): void {
    const { sessionId, update: payload } = update;
    if (this.kitPlanNormalizer) {
      const { events } = this.kitPlanNormalizer.apply(payload, {
        threadId: sessionId,
        turnId: this.currentTurnId ?? sessionId,
      });
      const [plan] = normalizedThreadToReplay(reduceNormalizedThread(events, sessionId)).entries;
      if (plan?.type === "plan") {
        this.upsertEntry({ ...plan, createdAt });
        return;
      }
    }
    this.upsertEntry({
      type: "plan",
      id: readString(payload, "planId") ?? `plan:${sessionId}`,
      createdAt,
      explanation: readString(payload, "explanation"),
      markdown: readString(payload, "markdown"),
      steps: readPlanSteps(payload),
    });
  }

  private upsertToolActivity(
    update: AcpSessionUpdate,
    kind: string,
    createdAt: number,
    toolCallId: string | undefined,
  ): void {
    const rawName = readString(update.update, "name");
    const scheduleLabel = this.fileEditOptions.antigravity
      ? antigravityScheduleLabel(update.update, toolCallId ? this.providerTools.get(toolCallId) : undefined)
      : undefined;
    const declared = scheduleLabel
      ? { name: "schedule", label: scheduleLabel }
      : readAcpProviderTool(update.update)
      ?? (rawName === "read_file"
        ? { name: rawName, kind: "read" }
        : rawName === "list_dir"
          ? { name: rawName, kind: "list" }
          : this.fileEditOptions.antigravity && (rawName === "write_file" || rawName === "edit_file")
            ? { name: rawName, kind: "edit" }
            : undefined);
    if (toolCallId && declared) {
      this.providerTools.set(toolCallId, {
        ...this.providerTools.get(toolCallId),
        ...declared,
      });
    }
    const providerTool = toolCallId
      ? this.providerTools.get(toolCallId)
      : declared;
    const previousFileRead = toolCallId ? this.fileReads.get(toolCallId) : undefined;
    const fileRead = readAcpFileRead(update.update, providerTool, previousFileRead)
      ?? previousFileRead;
    if (toolCallId && fileRead) {
      this.fileReads.set(toolCallId, fileRead);
    }
    const currentIndex = toolCallId ? this.typedEntryIndexes.get(`activity:${toolCallId}`) : undefined;
    const current = currentIndex !== undefined ? this.entries[currentIndex] : undefined;
    const followsTitleScript = current?.type === "activity"
      && isTitleOnlyAcpScript(current.details[0]?.command);
    const mcpToolName = readAcpMcpToolName(update.update);
    const mcpToolLabel = readAcpMcpToolLabel(update.update);
    const preferredMcpLabel = mcpToolLabel && mcpToolLabel !== mcpToolName
      ? mcpToolLabel
      : undefined;
    const previousInvokeSubAgent = toolCallId ? this.invokeSubAgents.get(toolCallId) : undefined;
    const parsedInvokeSubAgent = readAcpInvokeSubAgentDetails(update.update);
    const invokeSubAgent = parsedInvokeSubAgent
      ? { ...previousInvokeSubAgent, ...parsedInvokeSubAgent }
      : previousInvokeSubAgent;
    if (toolCallId && invokeSubAgent) {
      this.invokeSubAgents.set(toolCallId, invokeSubAgent);
      if (invokeSubAgent.role) this.invokeSubAgentRoles.set(toolCallId, invokeSubAgent.role);
    }
    this.upsertActivity(
      toolActivity(
        update,
        kind,
        createdAt,
        providerTool,
        fileRead,
        this.fileEditOptions,
        followsTitleScript,
        this.options.replayKit,
        invokeSubAgent,
      ),
      providerTool
        ? (label) => isProviderToolPlaceholder(label, providerTool)
        : undefined,
      scheduleLabel ?? fileRead?.label ?? preferredMcpLabel,
    );
  }

  private upsertActivity(
    activity: AppServerThreadActivityEntry,
    isPlaceholderLabel?: (label: string) => boolean,
    preferredLabel?: string,
  ): void {
    const activityWithTurn = this.withCurrentTurn(activity);
    const index = this.typedEntryIndexes.get(`activity:${activityWithTurn.id}`);
    if (index === undefined) {
      this.appendEntry(activityWithTurn);
      return;
    }
    this.entries[index] = mergeActivity(
      this.entries[index] as AppServerThreadActivityEntry,
      activityWithTurn,
      isPlaceholderLabel,
      preferredLabel,
    );
  }

  private upsertAgentWaitingActivity(turnId: string, createdAt: number): void {
    this.upsertActivity({
      type: "activity",
      id: agentWaitingActivityId(turnId),
      createdAt,
      summary: "Waiting for agent response",
      status: "in_progress",
      turn: {
        id: turnId,
        status: "in_progress",
        startedAt: createdAt,
      },
      details: [
        {
          id: `${agentWaitingActivityId(turnId)}:detail`,
          kind: "read",
          label: "The prompt was sent. Waiting for the agent provider to respond.",
          status: "in_progress",
        },
      ],
    });
  }

  private removeCurrentAgentWaitingActivity(): void {
    if (this.currentTurnId) {
      this.removeAgentWaitingActivity(this.currentTurnId);
    }
  }

  private removeAgentWaitingActivity(turnId: string): void {
    const id = agentWaitingActivityId(turnId);
    const index = this.entryIndexes.get(id);
    if (index === undefined) {
      return;
    }
    const entry = this.entries[index];
    if (
      index === this.entries.length - 1
      && entry?.id === id
      && this.typedEntryIndexes.get(`${entry.type}:${id}`) === index
    ) {
      // Fast O(1) path: waiting rows are appended at turn start and removed
      // before any later entry arrives in the common case, avoiding O(n²)
      // full-history rebuilds across multi-turn rollouts.
      this.entries.pop();
      this.entryIndexes.delete(id);
      this.typedEntryIndexes.delete(`${entry.type}:${id}`);
      const turnIndexes = entry.turn?.id ? this.turnEntryIndexes.get(entry.turn.id) : undefined;
      turnIndexes?.delete(index);
      return;
    }
    this.entries = this.entries.filter((candidate) => candidate.id !== id);
    this.rebuildEntryIndexes();
  }

  private upsertRetryActivity(update: AcpSessionUpdate, createdAt: number): void {
    const attempt = readNumber(update.update, "attempt");
    const maxRetries =
      readNumber(update.update, "max_retries")
      ?? readNumber(update.update, "maxRetries");
    const reason = readString(update.update, "reason")?.trim();
    if (
      this.openRetry
      && attempt !== undefined
      && attempt <= this.openRetry.attempts
    ) {
      // Grok counts attempts per model request, so a reset means the previous
      // request went through before this one failed.
      this.settleOpenRetry("completed");
    }
    const retry = this.openRetry ?? {
      id: `acp-retry:${update.sessionId}:${createdAt}`,
      attempts: 0,
    };
    this.openRetry = retry;
    retry.attempts = attempt ?? retry.attempts + 1;
    this.removeCurrentAgentWaitingActivity();
    const index = this.typedEntryIndexes.get(`activity:${retry.id}`);
    const existing = index === undefined ? undefined : this.entries[index];
    this.upsertEntry({
      type: "activity",
      id: retry.id,
      createdAt: existing?.createdAt ?? createdAt,
      summary: maxRetries
        ? `Retrying model request · attempt ${retry.attempts} of ${maxRetries}`
        : `Retrying model request · attempt ${retry.attempts}`,
      tone: "warning",
      status: "in_progress",
      details: [
        {
          id: `${retry.id}:reason`,
          kind: "read",
          label: reason || "The agent provider is retrying the model request.",
          status: "in_progress",
        },
      ],
    });
  }

  private upsertCompactionActivity(
    update: AcpSessionUpdate,
    kind: "auto_compact_started" | "auto_compact_completed",
    createdAt: number,
  ): void {
    const id = this.openCompactionId
      ?? `acp-compact:${update.sessionId}:${createdAt}`;
    const index = this.typedEntryIndexes.get(`activity:${id}`);
    const existing = index === undefined ? undefined : this.entries[index];
    let label: string;
    if (kind === "auto_compact_started") {
      this.openCompactionId = id;
      const percentage = readNumber(update.update, "percentage");
      label = readString(update.update, "reason")?.trim()
        || (percentage !== undefined
          ? `Context window ${percentage}% full`
          : "Context window is nearly full");
    } else {
      this.openCompactionId = undefined;
      const before = readNumber(update.update, "tokens_before");
      const after = readNumber(update.update, "tokens_after");
      const elapsedMs = readNumber(update.update, "elapsed_ms");
      label = before !== undefined && after !== undefined
        ? `${formatCount(before)} → ${formatCount(after)} tokens`
        : "Older context was summarized";
      if (elapsedMs !== undefined) {
        label += ` in ${formatDuration(elapsedMs)}`;
      }
    }
    const status = kind === "auto_compact_started" ? "in_progress" : "completed";
    this.upsertEntry({
      type: "activity",
      id,
      createdAt: existing?.createdAt ?? createdAt,
      summary: status === "in_progress" ? "Compacting context" : "Compacted context",
      status,
      details: [{ id: `${id}:detail`, kind: "read", label, status }],
    });
  }

  private upsertStandardCompactionActivity(
    update: AcpSessionUpdate,
    createdAt: number,
  ): void {
    const parsed = parseAcpCompactionUpdate(update.update);
    if (!parsed) {
      return;
    }
    const id = `acp-compaction:${update.sessionId}:${parsed.compactionId}`;
    const index = this.typedEntryIndexes.get(`activity:${id}`);
    const existing = index === undefined ? undefined : this.entries[index];
    const existingDetail = existing?.type === "activity" ? existing.details[0] : undefined;

    if (parsed.kind === "compaction_summary_chunk") {
      const priorText = this.streamedCompactionIds.has(id) ? existingDetail?.label : undefined;
      const nextText = appendBoundedTailText(
        priorText,
        parsed.text,
        MAX_ACP_NORMALIZER_COMPACTION_SUMMARY_CHARS,
      );
      this.streamedCompactionIds.add(id);
      const status = existing?.type === "activity" ? existing.status : "in_progress";
      const tone = existing?.type === "activity" ? existing.tone : undefined;
      this.upsertEntry({
        type: "activity",
        id,
        createdAt: existing?.createdAt ?? createdAt,
        summary: status === "completed" ? "Compacted context" : "Compacting context",
        status,
        ...(tone ? { tone } : {}),
        details: [{ id: `${id}:detail`, kind: "read", label: nextText, status }],
      });
      return;
    }

    const status: "in_progress" | "completed" | "failed" | "cancelled" =
      parsed.status === "completed"
        ? "completed"
        : parsed.status === "failed"
          ? "failed"
          : parsed.status === "cancelled"
            ? "cancelled"
            : "in_progress";
    if (status === "in_progress") {
      this.openCompactionId = id;
    } else if (this.openCompactionId === id) {
      this.openCompactionId = undefined;
    }
    const summary =
      status === "completed"
        ? "Compacted context"
        : status === "failed"
          ? "Context compaction failed"
          : status === "cancelled"
            ? "Context compaction stopped"
            : "Compacting context";
    if (parsed.summaryText) {
      this.streamedCompactionIds.add(id);
    }
    const existingSummary = this.streamedCompactionIds.has(id) ? existingDetail?.label : undefined;
    const label =
      parsed.error
      ?? (parsed.summaryText
        ? appendBoundedTailText(undefined, parsed.summaryText, MAX_ACP_NORMALIZER_COMPACTION_SUMMARY_CHARS)
        : undefined)
      ?? existingSummary
      ?? (status === "completed" ? "Older context was summarized" : "Summarizing conversation history");
    this.upsertEntry({
      type: "activity",
      id,
      createdAt: existing?.createdAt ?? createdAt,
      summary,
      status,
      ...(status === "failed" ? { tone: "warning" as const } : {}),
      details: [{ id: `${id}:detail`, kind: "read", label, status }],
    });
  }

  private upsertNoticeActivity(update: AcpSessionUpdate, createdAt: number): void {
    const notice = parseAcpNoticeUpdate(update.update);
    if (!notice) {
      return;
    }
    const id = `acp-notice:${update.sessionId}:${createdAt}:${this.generatedMessageSequence++}`;
    const isWarning = notice.severity === "warning" || notice.severity === "error";
    const status = notice.severity === "error" ? "failed" : "completed";
    const hasDistinctDescription = Boolean(
      notice.description && notice.description.trim() && notice.description.trim() !== notice.title.trim(),
    );
    this.upsertEntry({
      type: "activity",
      id,
      createdAt,
      summary: notice.title,
      status,
      ...(isWarning ? { tone: "warning" as const } : {}),
      details: hasDistinctDescription
        ? [
            {
              id: `${id}:detail`,
              kind: "read",
              label: notice.description!,
              status,
            },
          ]
        : [],
    });
  }

  private upsertVendorTaskActivity(update: AcpSessionUpdate, createdAt: number): void {
    const task = GROK_ACP_DIALECT.normalizeVendorTaskUpdate?.(update.update);
    if (!task) {
      return;
    }
    const id = `acp-task:${update.sessionId}:${task.taskId}`;
    const index = this.typedEntryIndexes.get(`activity:${id}`);
    const existing = index === undefined ? undefined : this.entries[index];
    if (existing?.type === "activity" && existing.status !== "in_progress") return;
    const taskCommand = unwrapAutomaticAcpCommand(task.command);
    const taskTitle =
      unwrapAutomaticAcpTitle(task.title) ?? taskCommand ?? `Background task ${task.taskId}`;
    const activity: AppServerThreadActivityEntry = {
      type: "activity",
      id,
      createdAt: existing?.createdAt ?? createdAt,
      summary: taskTitle,
      status: task.status,
      details: [{
        id,
        kind: "command",
        label: taskCommand ?? task.detail ?? taskTitle,
        status: task.status,
        ...(taskCommand ? { command: {
          displayCommand: taskCommand, cwd: task.cwd, output: task.detail, exitCode: task.exitCode,
        } } : {}),
      }],
    };
    if (existing?.type === "activity" && index !== undefined) {
      if (existing.status === activity.status && existing.summary === activity.summary
        && existing.details[0]?.label === activity.details[0]?.label) return;
      // The command can finish while another turn owns the foreground.
      this.lastVendorTaskActivity = { ...activity, turn: existing.turn };
      this.entries[index] = this.lastVendorTaskActivity;
    } else {
      this.lastVendorTaskActivity = task.status === "in_progress" ? this.withCurrentTurn(activity) : activity;
      this.appendEntry(this.lastVendorTaskActivity);
    }
  }

  private applyV2StateUpdate(update: AcpSessionUpdate, createdAt: number): void {
    const state = parseAcpV2StateUpdate(update.update);
    if (!state) {
      return;
    }
    if (state.state === "running") {
      this.status = "active";
      return;
    }
    if (state.state === "idle" && !update.deferTurnCompletion) {
      if (state.error?.message) {
        this.recordTurnFailed({
          sessionId: update.sessionId,
          turnId: this.currentTurnId ?? buildPendingTurnId(update.sessionId),
          error: state.error.message,
          receivedAt: createdAt,
        });
        return;
      }
      this.recordTurnFinished(
        undefined,
        createdAt,
        state.stopReason === "cancelled" ? "interrupted" : "completed",
      );
    }
  }

  private applyV2ToolCallContentChunk(update: AcpSessionUpdate, createdAt: number): void {
    const chunk = parseAcpV2ToolCallContentChunk(update.update);
    if (!chunk) {
      return;
    }
    const chunkText = readAcpContentText(chunk.content);
    if (!chunkText) {
      return;
    }
    this.knownToolCallIds.add(chunk.toolCallId);
    const id = chunk.toolCallId;
    const index = this.typedEntryIndexes.get(`activity:${id}`);
    const existing = index === undefined ? undefined : this.entries[index];
    if (existing?.type === "activity") {
      const details = existing.details.length > 0 ? [...existing.details] : [{
        id: `${id}:detail`,
        kind: "command" as const,
        label: existing.summary,
        status: existing.status,
      }];
      const first = details[0]!;
      const existingCommand = first.command;
      const nextOutput = appendBoundedTailText(
        existingCommand?.output,
        chunkText,
        MAX_ACP_NORMALIZER_TOOL_OUTPUT_CHARS,
      );
      details[0] = {
        ...first,
        command: {
          ...(existingCommand ?? {}),
          displayCommand: existingCommand?.displayCommand ?? first.label,
          source: existingCommand?.source ?? "tool",
          output: nextOutput,
        },
      };
      this.upsertEntry({ ...existing, details });
      return;
    }
    this.upsertEntry({
      type: "activity",
      id,
      createdAt,
      summary: "Tool call",
      status: "in_progress",
      details: [{
        id: `${id}:detail`,
        kind: "command",
        label: "Tool call",
        command: {
          displayCommand: "Tool call",
          source: "tool",
          output: appendBoundedTailText(undefined, chunkText, MAX_ACP_NORMALIZER_TOOL_OUTPUT_CHARS),
        },
        status: "in_progress",
      }],
    });
  }

  private applyV2PlanUpdate(update: AcpSessionUpdate, createdAt: number): void {
    const parsed = parseAcpV2PlanUpdate(update.update);
    if (!parsed) {
      return;
    }
    const id = `acp-plan:${update.sessionId}:${parsed.planId}`;
    if (parsed.kind === "plan_removed") {
      const index = this.typedEntryIndexes.get(`plan:${id}`);
      if (index !== undefined) {
        this.entries = this.entries.filter((entry) => !(entry.type === "plan" && entry.id === id));
        this.rebuildEntryIndexes();
      }
      return;
    }
    const index = this.typedEntryIndexes.get(`plan:${id}`);
    const existing = index === undefined ? undefined : this.entries[index];
    if (parsed.planType === "markdown") {
      this.upsertEntry({
        type: "plan",
        id,
        createdAt: existing?.createdAt ?? createdAt,
        markdown: parsed.content,
        steps: [],
      });
      return;
    }
    if (parsed.planType === "file") {
      this.upsertEntry({
        type: "plan",
        id,
        createdAt: existing?.createdAt ?? createdAt,
        explanation: parsed.uri,
        steps: [],
      });
      return;
    }
    this.upsertEntry({
      type: "plan",
      id,
      createdAt: existing?.createdAt ?? createdAt,
      steps: parsed.entries.map((entry) => ({
        step: entry.content,
        status:
          entry.status === "in_progress" || entry.status === "completed"
            ? entry.status
            : "pending",
      })),
    });
  }

  private applyV2TerminalUpdate(update: AcpSessionUpdate, createdAt: number): void {
    const parsed = parseAcpV2TerminalUpdate(update.update);
    if (!parsed) {
      return;
    }
    const id = `acp-terminal:${update.sessionId}:${parsed.terminalId}`;
    const index = this.typedEntryIndexes.get(`activity:${id}`);
    const existing = index === undefined ? undefined : this.entries[index];
    const existingDetail = existing?.type === "activity" ? existing.details[0] : undefined;
    const existingCommand = existingDetail?.command;

    if (parsed.kind === "terminal_output_chunk") {
      let termBuffer = this.v2TerminalBuffers.get(id);
      if (!termBuffer) {
        termBuffer = new AcpBoundedUtf8Buffer(MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES);
        if (existingCommand?.output) {
          termBuffer.append(existingCommand.output);
        }
        this.v2TerminalBuffers.set(id, termBuffer);
      }
      termBuffer.append(Buffer.from(parsed.dataBase64, "base64"));
      const { output } = termBuffer.readText({ dropIncompleteTrailingSequence: true });
      const status = (existing?.type === "activity" ? existing.status : undefined) ?? "in_progress";
      const label = existingDetail?.label ?? "Terminal";
      this.upsertEntry({
        type: "activity",
        id,
        createdAt: existing?.createdAt ?? createdAt,
        summary: existing?.type === "activity" ? existing.summary : label,
        status,
        details: [{
          id,
          kind: "command",
          label,
          command: {
            ...(existingCommand ?? {}),
            displayCommand: existingCommand?.displayCommand ?? label,
            output,
          },
          status,
        }],
      });
      return;
    }

    const rawCommand = parsed.command === undefined
      ? existingCommand?.rawCommand
      : unwrapAutomaticAcpCommand(parsed.command ?? undefined);
    const label = rawCommand
      ? formatCommandLabel(rawCommand)
      : (existingDetail?.label ?? "Terminal");
    const cwd = parsed.cwd === undefined
      ? existingCommand?.cwd
      : (parsed.cwd ?? undefined);
    let output: string | undefined;
    if (parsed.outputBase64 === undefined) {
      output = existingCommand?.output;
    } else if (parsed.outputBase64 === null) {
      this.v2TerminalBuffers.delete(id);
      output = undefined;
    } else {
      let termBuffer = this.v2TerminalBuffers.get(id);
      if (!termBuffer) {
        termBuffer = new AcpBoundedUtf8Buffer(MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES);
        this.v2TerminalBuffers.set(id, termBuffer);
      }
      termBuffer.reset(Buffer.from(parsed.outputBase64, "base64"));
      output = termBuffer.readText().output;
    }
    const exitCode = parsed.exitCode === undefined
      ? existingCommand?.exitCode
      : (parsed.exitCode ?? undefined);
    if (parsed.signal && exitCode === undefined) {
      const signalNote = `[terminated by ${parsed.signal}]`;
      if (!output) {
        output = signalNote;
      } else if (!output.includes(signalNote)) {
        output = appendBoundedTailText(
          output,
          output.endsWith("\n") ? signalNote : `\n${signalNote}`,
          MAX_ACP_NORMALIZER_TERMINAL_OUTPUT_BYTES,
        );
      }
    }
    const existingStatus = existing?.type === "activity" ? existing.status : undefined;
    const status: "in_progress" | "completed" | "failed" | "cancelled" =
      parsed.exitCode !== undefined && parsed.exitCode !== null
        ? parsed.exitCode === 0 ? "completed" : "failed"
        : parsed.signal
          ? "failed"
          : existingStatus ?? "in_progress";
    this.upsertEntry({
      type: "activity",
      id,
      createdAt: existing?.createdAt ?? createdAt,
      summary: label,
      status,
      details: [{
        id,
        kind: "command",
        label,
        command: {
          displayCommand: rawCommand ?? existingCommand?.displayCommand ?? label,
          ...(rawCommand ? { rawCommand } : {}),
          ...(cwd ? { cwd } : {}),
          ...(output !== undefined ? { output } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
        },
        status,
      }],
    });
  }

  private upsertSubAgentActivity(
    update: AcpSessionUpdate,
    kind: "subagent_spawned" | "subagent_progress" | "subagent_finished",
    createdAt: number,
  ): void {
    const subAgentId =
      readString(update.update, "subagent_id")
      ?? readString(update.update, "child_session_id")
      ?? "unknown";
    const id = `acp-subagent:${update.sessionId}:${subAgentId}`;
    const state = this.subAgents.get(id) ?? { createdAt };
    this.subAgents.set(id, state);
    state.description =
      readString(update.update, "description")?.trim() || state.description;
    state.type = readString(update.update, "subagent_type") ?? state.type;
    state.model = readString(update.update, "model") ?? state.model;
    state.toolCalls =
      readNumber(update.update, "tool_call_count")
      ?? readNumber(update.update, "tool_calls")
      ?? state.toolCalls;
    state.tokens = readNumber(update.update, "tokens_used") ?? state.tokens;
    state.durationMs = readNumber(update.update, "duration_ms") ?? state.durationMs;
    if (kind === "subagent_finished") {
      state.status =
        readString(update.update, "status") === "completed" ? "completed" : "failed";
    }
    const status = state.status ?? "in_progress";
    const verb = status === "completed"
      ? "Sub-agent finished"
      : status === "failed" ? "Sub-agent failed" : "Sub-agent";
    const label = [
      state.type,
      state.model,
      state.toolCalls !== undefined
        ? `${formatCount(state.toolCalls)} tool ${state.toolCalls === 1 ? "call" : "calls"}`
        : undefined,
      state.tokens !== undefined ? `${formatCount(state.tokens)} tokens` : undefined,
      state.durationMs !== undefined ? formatDuration(state.durationMs) : undefined,
    ].filter(Boolean).join(" · ");
    const index = this.typedEntryIndexes.get(`activity:${id}`);
    const existing = index === undefined ? undefined : this.entries[index];
    this.upsertEntry({
      type: "activity",
      id,
      createdAt: existing?.createdAt ?? state.createdAt,
      summary: state.description ? `${verb}: ${state.description}` : verb,
      status,
      details: [
        {
          id: `${id}:detail`,
          kind: "read",
          label: label || "Running",
          status,
        },
      ],
    });
  }

  private settleOpenCompaction(status: "completed" | "failed" | "cancelled"): void {
    const id = this.openCompactionId;
    if (!id) {
      return;
    }
    this.openCompactionId = undefined;
    const index = this.typedEntryIndexes.get(`activity:${id}`);
    const entry = index === undefined ? undefined : this.entries[index];
    if (index === undefined || entry?.type !== "activity") {
      return;
    }
    this.entries[index] = {
      ...entry,
      summary: status === "failed"
        ? "Context compaction failed"
        : status === "cancelled" ? "Context compaction stopped" : "Compacted context",
      status,
      details: entry.details.map((detail) => ({ ...detail, status })),
    };
  }

  private settleOpenRetry(status: "completed" | "failed" | "cancelled"): void {
    const retry = this.openRetry;
    if (!retry) {
      return;
    }
    this.openRetry = undefined;
    const index = this.typedEntryIndexes.get(`activity:${retry.id}`);
    const entry = index === undefined ? undefined : this.entries[index];
    if (index === undefined || entry?.type !== "activity") {
      return;
    }
    const count = retry.attempts;
    this.entries[index] = {
      ...entry,
      summary: status === "failed"
        ? `Model request failed after ${count} ${count === 1 ? "retry" : "retries"}`
        : status === "cancelled"
          ? `Stopped after ${count} ${count === 1 ? "retry" : "retries"}`
          : `Retried model request ${count} ${count === 1 ? "time" : "times"}`,
      status,
      details: entry.details.map((detail) => ({ ...detail, status })),
    };
  }

  private upsertEntry(entry: AppServerThreadEntry): void {
    const entryWithTurn = this.withCurrentTurn(entry);
    const index = this.entryIndexes.get(entryWithTurn.id);
    if (index === undefined) {
      this.appendEntry(entryWithTurn);
      return;
    }
    const previous = this.entries[index];
    const previousType = previous?.type;
    const previousTurnId = previous?.turn?.id;
    this.entries[index] = entryWithTurn;
    if (previousType !== entryWithTurn.type) {
      this.rebuildEntryIndexes();
    } else if (entryWithTurn.turn?.id !== previousTurnId) {
      if (previousTurnId) this.turnEntryIndexes.get(previousTurnId)?.delete(index);
      if (entryWithTurn.turn?.id) this.indexTurnEntry(entryWithTurn.turn.id, index);
    }
  }

  private indexTurnEntry(turnId: string, index: number): void {
    const turnIndexes = this.turnEntryIndexes.get(turnId);
    if (turnIndexes) {
      turnIndexes.add(index);
    } else {
      this.turnEntryIndexes.set(turnId, new Set([index]));
    }
  }

  private insertEntry(index: number, entry: AppServerThreadEntry): void {
    // Keep first matches in the unchanged prefix. Re-index only the inserted
    // row and those displaced by the splice, in their new transcript order.
    for (let i = index; i < this.entries.length; i++) {
      const displaced = this.entries[i]!;
      if (this.entryIndexes.get(displaced.id) === i) this.entryIndexes.delete(displaced.id);
      const key = `${displaced.type}:${displaced.id}`;
      if (this.typedEntryIndexes.get(key) === i) this.typedEntryIndexes.delete(key);
      if (displaced.turn) this.turnEntryIndexes.get(displaced.turn.id)?.delete(i);
    }
    this.entries.splice(index, 0, entry);
    for (let i = index; i < this.entries.length; i++) this.indexEntry(this.entries[i]!, i);
  }

  private appendEntry(entry: AppServerThreadEntry): void {
    const index = this.entries.length;
    this.entries.push(entry);
    this.indexEntry(entry, index);
  }

  private indexEntry(entry: AppServerThreadEntry, index: number): void {
    if (entry.turn?.error) this.lastErrorIndex = index;
    // Preserve find/findIndex's first-match semantics even if a provider reuses
    // an ID across message/activity/plan types.
    if (!this.entryIndexes.has(entry.id)) {
      this.entryIndexes.set(entry.id, index);
    }
    const key = `${entry.type}:${entry.id}`;
    if (!this.typedEntryIndexes.has(key)) {
      this.typedEntryIndexes.set(key, index);
    }
    if (entry.turn?.id) {
      this.indexTurnEntry(entry.turn.id, index);
    }
  }

  private rebuildEntryIndexes(): void {
    this.entryIndexes.clear();
    this.typedEntryIndexes.clear();
    this.lastErrorIndex = undefined;
    this.turnEntryIndexes.clear();
    this.entries.forEach((entry, index) => this.indexEntry(entry, index));
  }

  private appendMessage(message: AppServerThreadMessage): void {
    const index = this.messages.length;
    this.messages.push(message);
    this.messageIndexes.set(message.id, index);
    this.indexLastMessage(message, index);
  }

  private indexLastMessage(message: AppServerThreadMessage, index: number): void {
    if (message.role === "user") {
      this.lastUserMessageIndex = index;
    } else if (message.role === "assistant") {
      this.lastAssistantMessageIndex = index;
    }
  }

  private rebuildMessageIndexes(): void {
    this.messageIndexes.clear();
    this.lastUserMessageIndex = undefined;
    this.lastAssistantMessageIndex = undefined;
    this.messages.forEach((message, index) => {
      this.messageIndexes.set(message.id, index);
      this.indexLastMessage(message, index);
    });
  }

  private upsertMessage(message: AppServerThreadMessage): void {
    const existingMessageIndex = this.messageIndexes.get(message.id);
    if (existingMessageIndex === undefined) {
      this.appendMessage(message);
    } else {
      const previousRole = this.messages[existingMessageIndex]?.role;
      this.messages[existingMessageIndex] = message;
      if (previousRole !== message.role) {
        this.rebuildMessageIndexes();
      }
    }

    this.upsertEntry({
      type: "message",
      id: message.id,
      role: message.role,
      text: message.text,
      ...(message.parts?.length ? { parts: message.parts } : {}),
      createdAt: message.createdAt,
    });
  }

  private appendMessageChunk(params: {
    id: string;
    phase?: AppServerTranscriptPhase;
    role: "assistant" | "user";
    text: string;
    parts?: AppServerThreadMessagePart[];
    createdAt: number;
  }): void {
    const messageIndex = this.messageIndexes.get(params.id);
    const existingMessage = messageIndex === undefined
      ? undefined : this.messages[messageIndex];
    if (existingMessage) {
      const nextText = params.text
        ? appendAcpTranscriptChunk(existingMessage.text, params.text, params.phase)
        : existingMessage.text;
      existingMessage.text = nextText;
      const mergedParts = mergeMessageChunkParts(existingMessage.parts, nextText, params.parts);
      if (mergedParts) {
        existingMessage.parts = mergedParts;
      }
    } else {
      const initialParts = initialMessageChunkParts(params.text, params.parts);
      this.appendMessage({
        id: params.id,
        role: params.role,
        text: params.text,
        ...(initialParts?.length ? { parts: initialParts } : {}),
        createdAt: params.createdAt,
      });
    }

    const entryIndex = this.typedEntryIndexes.get(`message:${params.id}`);
    const existingEntry = entryIndex === undefined
      ? undefined : this.entries[entryIndex];
    if (existingEntry?.type === "message") {
      const nextText = params.text
        ? appendAcpTranscriptChunk(existingEntry.text, params.text, params.phase)
        : existingEntry.text;
      existingEntry.text = nextText;
      const mergedParts = mergeMessageChunkParts(existingEntry.parts, nextText, params.parts);
      if (mergedParts) {
        existingEntry.parts = mergedParts;
      }
    } else {
      const initialParts = initialMessageChunkParts(params.text, params.parts);
      this.appendEntry(this.withCurrentTurn({
        type: "message",
        id: params.id,
        phase: params.phase,
        role: params.role,
        text: params.text,
        ...(initialParts?.length ? { parts: initialParts } : {}),
        createdAt: params.createdAt,
      }));
    }
  }

  private withCurrentTurn<T extends AppServerThreadEntry>(entry: T): T {
    if (!this.currentTurnId) {
      return entry;
    }
    return {
      ...entry,
      turn: {
        id: this.currentTurnId,
        status: "in_progress",
        ...(this.currentTurnStartedAt !== undefined
          ? { startedAt: this.currentTurnStartedAt }
          : {}),
      },
    };
  }

  private completeTurnEntries(
    turnId: string,
    status: "completed" | "failed" | "interrupted",
    completedAt: number,
  ): void {
    const indexes = this.turnEntryIndexes.get(turnId);
    if (!indexes || indexes.size === 0) {
      return;
    }
    for (const index of indexes) {
      const entry = this.entries[index];
      if (!entry || entry.turn?.id !== turnId) {
        continue;
      }
      const startedAt = entry.turn.startedAt ?? this.currentTurnStartedAt;
      const settledReasoning =
        entry.type === "reasoning" && entry.status === "in_progress"
          ? {
              status: "completed" as const,
              completedAt,
              ...(typeof entry.createdAt === "number" && completedAt >= entry.createdAt
                ? { durationMs: completedAt - entry.createdAt }
                : {}),
            }
          : {};
      this.entries[index] = {
        ...entry,
        ...settledReasoning,
        turn: {
          ...entry.turn,
          status,
          completedAt,
          ...(startedAt !== undefined
            ? {
                startedAt,
                durationMs: Math.max(0, completedAt - startedAt),
              }
            : {}),
        },
      };
      if (this.activeReasoningEntry?.id === entry.id) {
        this.activeReasoningEntry = undefined;
      }
    }
  }
}

function lowerBound(sorted: readonly number[], target: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (sorted[mid]! < target) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

function firstIndexAtOrAfter(
  sorted: readonly number[],
  target: number,
): number | undefined {
  const pos = lowerBound(sorted, target);
  return pos < sorted.length ? sorted[pos] : undefined;
}

export function appendAcpTranscriptChunk(
  existing: string,
  next: string,
  phase: AppServerTranscriptPhase | undefined,
): string {
  // Final ACP text is a stream of literal deltas. A chunk can start inside
  // Markdown syntax, so guessing a paragraph boundary can corrupt the reply.
  if (phase === "final" || !existing || !next) {
    return `${existing}${next}`;
  }
  if (shouldSeparateTranscriptChunks(existing, next)) {
    return `${existing}\n\n${next}`;
  }
  return `${existing}${next}`;
}

function shouldSeparateTranscriptChunks(existing: string, next: string): boolean {
  if (/\s$/.test(existing)) {
    return false;
  }
  return /^(?:#{1,6}\s|\*\*[^*]+?\*\*(?:\s|$))/.test(next);
}

/** Updates that prove the model is answering again after a retry. */
export function isAcpModelProgressUpdate(
  kind: string,
  update: Record<string, unknown>,
): boolean {
  if (kind === "agent_message_chunk" || kind === "agent_thought_chunk") {
    const text =
      readContentText(update, "content") ?? readString(update, "text") ?? "";
    return text.trim().length > 0;
  }
  // Only output the model produced counts. Tool updates and terminal output
  // can come from a local command that runs while the model is down, and a
  // turn end says nothing about whether the model answered: a stopped turn
  // did not recover. Turn ends settle retries through their own paths.
  return (
    kind === "tool_call"
    || kind === "plan"
    // Grok's transient marker for a model response that finished.
    || kind === "response_completed"
  );
}

function readKind(update: Record<string, unknown>): string {
  return (
    readString(update, "sessionUpdate") ??
    readString(update, "session_update") ??
    readString(update, "kind") ??
    readString(update, "type") ??
    "unknown"
  );
}

export function readAcpTopicTitle(
  update: Record<string, unknown>,
): string | undefined {
  const sessionUpdate =
    readString(update, "sessionUpdate") ?? readString(update, "session_update");

  // Grok ACP emits a dedicated vendor notification at the end of the first
  // turn carrying the auto-generated session title:
  //   { method: "_x.ai/session_notification",
  //     params: { sessionId, update: { sessionUpdate: "session_summary_generated",
  //                                    session_summary: "<title text>" } } }
  // The acp-client routes that vendor method through the same applySessionUpdate
  // path as standard session/update, so the inner `update` lands here. Extract
  // the summary verbatim — no parsing required, unlike the tool-call path below.
  if (sessionUpdate === "session_summary_generated") {
    const summary = (
      readString(update, "session_summary") ??
      readString(update, "sessionSummary")
    )?.trim();
    return summary || undefined;
  }

  // Standard ACP session metadata:
  //   { sessionUpdate: "session_info_update", title?: string | null,
  //     updatedAt?: string | null }
  // `title` is a tri-state (absent / null-to-clear / string). Only a non-empty
  // string names a topic; the other two carry no title to adopt.
  if (isAcpSessionMetadataUpdateKind(sessionUpdate)) {
    return readString(update, "title")?.trim() || undefined;
  }

  const kind = readString(update, "kind");
  const isToolUpdate =
    sessionUpdate === "tool_call" ||
    sessionUpdate === "tool_call_update" ||
    kind === "tool_call" ||
    kind === "tool_call_update" ||
    kind === "think";
  if (!isToolUpdate) {
    return undefined;
  }

  const title = readString(update, "title")?.trim();
  if (!title) {
    return undefined;
  }
  const quotedMatch = /^Update topic to:\s*["“](.+?)["”]\s*$/iu.exec(title);
  const fallbackMatch = /^Update topic to:\s*(.+)$/iu.exec(title);
  const topic = (quotedMatch?.[1] ?? fallbackMatch?.[1])?.trim();
  return topic || undefined;
}

/**
 * ACP has no required per-update timestamp field, but several providers add
 * one as an extension. Prefer it to local receipt time when it is a real Unix
 * timestamp so a provider's historical session replay keeps its chronology.
 */
export function readAcpUpdateTimestamp(
  update: Record<string, unknown>,
): number | undefined {
  for (const record of [update, asRecord(update._meta)]) {
    if (!record) {
      continue;
    }
    for (const key of [
      "agentTimestampMs",
      "agent_timestamp_ms",
      "createdAt",
      "created_at",
      "occurredAt",
      "occurred_at",
      "timestamp",
    ]) {
      const timestamp = parseAcpUpdateTimestamp(record[key]);
      if (timestamp !== undefined) {
        return timestamp;
      }
    }
  }
  return undefined;
}

function parseAcpUpdateTimestamp(value: unknown): number | undefined {
  if (typeof value === "number") {
    return normalizeAcpUpdateTimestamp(value);
  }
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const numeric = Number(value);
  if (Number.isFinite(numeric)) {
    return normalizeAcpUpdateTimestamp(numeric);
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function normalizeAcpUpdateTimestamp(value: number): number | undefined {
  if (!Number.isFinite(value)) {
    return undefined;
  }
  // Seconds are common in CLI extension payloads; internally PwrAgent uses
  // epoch milliseconds. Refuse small counters/durations that are not dates.
  if (value >= 946_684_800 && value < 10_000_000_000) {
    return Math.trunc(value * 1_000);
  }
  return value >= 946_684_800_000 ? Math.trunc(value) : undefined;
}

function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function readBoolean(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function agentWaitingActivityId(turnId: string): string {
  return `agent-waiting:${turnId}`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseAcpSyntheticImageAnnotation(text: string): string | undefined {
  const trimmed = text.trim();
  const attachedMatch = /^Attached image filename:\s*(.+)$/u.exec(trimmed);
  if (attachedMatch?.[1]?.trim()) {
    return attachedMatch[1].trim();
  }
  // `[Image attached: <name>. This model cannot view images; …]`, or
  // `[Local image: <name>]` from a model that can view it and from older
  // transcripts.
  return parseAcpImageLine(trimmed);
}

function extractAcpSyntheticImageAnnotations(text: string): {
  text: string;
  fileNames: string[];
} {
  const lines = text.split(/\r?\n/u);
  const remaining: string[] = [];
  const fileNames: string[] = [];
  let droppedPlaceholder = false;
  let insideFence = false;
  for (const line of lines) {
    if (/^\s*```/u.test(line)) {
      insideFence = !insideFence;
      remaining.push(line);
      continue;
    }
    // PwrAgent's stand-in for an image it could not send inline (a remote
    // URL). It names nothing, so it binds to no part and is only dropped.
    if (!insideFence && line.trim() === ACP_UNSENT_IMAGE_PLACEHOLDER) {
      droppedPlaceholder = true;
      continue;
    }
    const annotation = !insideFence ? parseAcpSyntheticImageAnnotation(line) : undefined;
    if (annotation) {
      fileNames.push(annotation);
    } else {
      remaining.push(line);
    }
  }
  if (fileNames.length === 0 && !droppedPlaceholder) {
    return { text, fileNames: [] };
  }
  return {
    text: remaining.join("\n").trim(),
    fileNames,
  };
}

function readAcpUserImagePart(
  content: unknown,
  fallbackAlt?: string,
): AppServerThreadImagePart | undefined {
  const block = asRecord(content);
  if (!block || block.type !== "image") {
    return undefined;
  }
  const mimeType = readString(block, "mimeType") ?? readString(block, "mime_type");
  const data = readString(block, "data");
  if (mimeType?.startsWith("image/") && data) {
    return {
      type: "image",
      ...(fallbackAlt ? { alt: fallbackAlt } : {}),
      url: `data:${mimeType};base64,${data}`,
    };
  }
  const uri = readString(block, "uri");
  if (uri && isAcceptedAcpImageUri(uri)) {
    return {
      type: "image",
      ...(fallbackAlt ? { alt: fallbackAlt } : {}),
      url: uri,
    };
  }
  return undefined;
}

function isAcceptedAcpImageUri(uri: string): boolean {
  const parsed = parseTranscriptImageUrl(uri);
  switch (parsed.kind) {
    case "inline-data":
      return parsed.mimeType.startsWith("image/");
    case "local-file":
    case "remote-http":
      return true;
    case "federated":
      return parsed.ownerImage !== undefined;
    case "malformed-protocol":
    case "file":
    case "blob":
    case "other":
      return false;
    default:
      return assertNever(parsed, "isAcceptedAcpImageUri");
  }
}

export function readAcpMessageParts(
  record: Record<string, unknown>,
  key = "parts",
): AppServerThreadMessagePart[] | undefined {
  const value = record[key];
  if (!Array.isArray(value)) {
    return undefined;
  }
  const parts = value.flatMap((part): AppServerThreadMessagePart[] => {
    const item = asRecord(part);
    if (!item) {
      return [];
    }
    if (item.type === "image") {
      const url = readString(item, "url");
      const alt = readString(item, "alt");
      return url
        ? [
            {
              type: "image",
              url,
              ...(alt ? { alt } : {}),
            } satisfies AppServerThreadImagePart,
          ]
        : [];
    }
    if (item.type === "file") {
      const name = readString(item, "name");
      if (!name) {
        return [];
      }
      const mimeType = readString(item, "mimeType");
      const sizeBytes = readNumber(item, "sizeBytes");
      return [
        {
          type: "file",
          name,
          ...(mimeType ? { mimeType } : {}),
          ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        },
      ];
    }
    if (item.type === "text") {
      const text = readString(item, "text");
      return text ? [{ type: "text", text }] : [];
    }
    return [];
  });
  return parts.length > 0 ? parts : undefined;
}

function readMessageParts(
  record: Record<string, unknown>,
): AppServerThreadMessagePart[] | undefined {
  return readAcpMessageParts(record, "parts");
}

export function readRecordedAcpPrompt(record: Record<string, unknown>): {
  prompt: string;
  parts?: AppServerThreadMessagePart[];
} {
  const prompt = readString(record, "prompt") ?? "";
  const parts = readMessageParts(record);
  const open = `${MANAGED_REVIEW_CONTEXT_OPEN_MARKER}\n\n`;
  if (record.reviewContextInjected === false || !prompt.startsWith(open)) return { prompt, parts };

  const close = `\n\n${MANAGED_REVIEW_CONTEXT_CLOSE_MARKER}`;
  if (parts?.length) {
    const first = parts[0];
    // The writer put the entire review in its own first text part. Use that
    // boundary because a finding can quote the closing marker in its body.
    if (parts.length > 1 && first?.type === "text"
      && first.text.startsWith(open) && first.text.endsWith(close)
      && (prompt === first.text || prompt.startsWith(`${first.text}\n`))) {
      return { prompt: prompt.slice(first.text.length + 1), parts: parts.slice(1) };
    }
    return { prompt, parts };
  }

  // Older records without parts can only be identified by a complete envelope.
  const closeAt = prompt.indexOf(close, open.length);
  if (closeAt < 0) return { prompt, parts };
  const reply = prompt.slice(closeAt + close.length);
  return { prompt: !reply || reply.startsWith("\n") ? reply.trimStart() : prompt, parts };
}

function normalizeUserPrompt(
  prompt: string,
  parts: AppServerThreadMessagePart[] | undefined,
): { text: string; parts?: AppServerThreadMessagePart[] } {
  if (parts?.length) {
    return { text: prompt, parts };
  }

  const images: AppServerThreadImagePart[] = [];
  const text = prompt
    .replace(
      /\s*\[Image:\s*(data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+)\]\s*/giu,
      (_match, url: string) => {
        images.push({ type: "image", url });
        return "\n";
      },
    )
    .trim();

  if (images.length === 0) {
    return { text: prompt };
  }

  return {
    text,
    parts: [
      ...(text ? [{ type: "text" as const, text }] : []),
      ...images,
    ],
  };
}

function readToolOutput(record: Record<string, unknown>): string | undefined {
  const contentText = readContentText(record, "content");
  return sanitizeAcpToolOutput(
    readString(record, "output")
      ?? readString(record, "stdout")
      ?? readString(record, "stderr")
      ?? readString(record, "result")
      ?? (readAcpToolContentCommand(record) ? undefined : contentText),
  );
}

function isModeUpdateMarker(text: string): boolean {
  return /^\[MODE_UPDATE\]\s*[A-Za-z0-9_-]+\s*$/.test(text.trim());
}

function readContentText(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  return readAcpContentText(record[key]);
}

/**
 * Whether a message's text is the Gemini CLI `<session_context>` environment
 * block — the date/OS/workspace/directory-tree preamble Gemini injects (and
 * re-emits as a user_message_chunk on session/load). It is agent boilerplate,
 * not a user turn, so it must never appear in the transcript. Used both to keep
 * it out of the rendered replay and to stop persisting it into the rollout.
 */
export function isAcpSessionContextBoilerplate(text: string | undefined): boolean {
  return text !== undefined && text.trimStart().startsWith("<session_context>");
}

export function isAcpSystemReminderBoilerplate(text: string | undefined): boolean {
  return text !== undefined && text.trimStart().startsWith("<system-reminder>");
}

export function isAcpUserBoilerplateMessage(text: string | undefined): boolean {
  return (
    isAcpSessionContextBoilerplate(text) ||
    isAcpSystemReminderBoilerplate(text) ||
    text?.trimStart().startsWith(`Content of ${ACP_WORKSPACE_HISTORY_URI}:\n`) === true
  );
}

export function readAcpContentText(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }

  if (Array.isArray(value)) {
    const parts = value
      .map((item) => readAcpContentText(item))
      .filter((item): item is string => Boolean(item));
    return parts.length > 0 ? parts.join("\n") : undefined;
  }

  if (!value || typeof value !== "object") {
    return undefined;
  }

  const content = value as Record<string, unknown>;
  if (content.type === "text" && typeof content.text === "string") {
    return content.text;
  }
  if (content.type === "resource_link") {
    return (
      readString(content, "title")
      ?? readString(content, "name")
      ?? readString(content, "uri")
    );
  }
  if (content.type === "audio") {
    const mimeType = readString(content, "mimeType");
    return mimeType ? `[Audio: ${mimeType}]` : "[Audio]";
  }
  return (
    readAcpContentText(content.content) ??
    readAcpContentText(content.text) ??
    readAcpContentText(content.output) ??
    readAcpContentText(content.result)
  );
}

function readPlanSteps(record: Record<string, unknown>): AppServerThreadPlanEntry["steps"] {
  const steps = Array.isArray(record.steps) ? record.steps : [];
  return steps.flatMap((step) => {
    if (typeof step === "string") {
      return [{ step, status: "pending" as const }];
    }
    const stepRecord = asRecord(step);
    if (!stepRecord) {
      return [];
    }
    const text = readString(stepRecord, "step") ?? readString(stepRecord, "content");
    if (!text) {
      return [];
    }
    const status = readString(stepRecord, "status");
    return [{
      step: text,
      status: status === "in_progress" || status === "completed" ? status : "pending",
    }];
  });
}

function toolActivity(
  update: AcpSessionUpdate,
  kind: string,
  createdAt: number,
  providerTool?: AcpProviderTool,
  fileRead?: AcpFileRead,
  fileEditOptions?: ReadAcpFileEditOptions,
  followsTitleScript = false,
  replayKit?: AcpReplayKit,
  trackedInvokeSubAgent?: AcpInvokeSubAgentDetails,
): AppServerThreadActivityEntry {
  const id =
    readAcpToolCallId(update.update) ??
    `${kind}:${update.sessionId}`;
  // Antigravity's generic live tool starts and file-edit completions both
  // use the call ID. Replay must use the same identity to acknowledge them.
  const detailId = fileEditOptions?.antigravity ? id : `${id}:detail`;
  const webSearch = readAcpWebSearch(update.update);
  if (webSearch) {
    const status = normalizeToolActivityStatus(readString(update.update, "status"));
    const summary = formatWebSearchLabel(status === "in_progress");
    const detailLabel = webSearch.query
      ? `${summary}: ${webSearch.query}`
      : summary;
    return {
      type: "activity",
      id,
      createdAt,
      summary,
      status,
      details:
        webSearch.query || webSearch.sources.length
          ? [
              {
                id: detailId,
                kind: "read",
                label: detailLabel,
                status,
              },
              ...webSearch.sources.slice(0, 5).flatMap((source, index) => {
                const label = source.title ?? source.url;
                return label
                  ? [
                      {
                        id: `${id}:source:${index + 1}`,
                        kind: "read" as const,
                        label,
                        url: source.url,
                      },
                    ]
                  : [];
              }),
            ]
          : [],
    };
  }

  const invokeSubAgent = trackedInvokeSubAgent ?? readAcpInvokeSubAgentDetails(update.update);
  if (invokeSubAgent) {
    const status = readToolActivityStatus(update.update) ?? "in_progress";
    const summary = formatAcpInvokeSubAgentLabel(invokeSubAgent, status);
    const metaLabel = [
      invokeSubAgent.typeName,
      invokeSubAgent.model,
    ].filter(Boolean).join(" · ");
    const output = readToolOutput(update.update);
    return {
      type: "activity",
      id,
      createdAt,
      summary,
      status,
      details: [
        {
          id: detailId,
          kind: "read",
          label: metaLabel ? `${summary} (${metaLabel})` : summary,
          status,
          ...(invokeSubAgent.prompt || output
            ? {
                command: {
                  displayCommand: invokeSubAgent.prompt ?? summary,
                  rawCommand: "invoke_subagent",
                  source: "tool" as const,
                  ...(output ? { output } : {}),
                },
              }
            : {}),
        },
      ],
    };
  }

  const webFetchUrl = readAcpWebFetchUrl(update.update);
  const codeSearch = readAcpCodeSearch(update.update);
  if (codeSearch) {
    const status = normalizeToolActivityStatus(
      readString(update.update, "status"),
    );
    const summary =
      status === "in_progress" ? "Searching code" : "Searched code";
    const detailLabel = codeSearch.query
      ? `${summary}: ${codeSearch.query}`
      : summary;
    const output = readToolOutput(update.update);
    const exitCode = readNumber(update.update, "exitCode");
    return {
      type: "activity",
      id,
      createdAt,
      summary: detailLabel,
      status,
      details: [
        {
          id: detailId,
          kind: "read",
          label: detailLabel,
          command: {
            displayCommand: codeSearch.invocation,
            source: "tool",
            output,
            exitCode,
          },
        },
      ],
    };
  }
  const fileEdit = readAcpFileEdit(update.update, fileEditOptions, providerTool);
  if (fileEdit) {
    const label = `${fileEdit.verb} ${fileBaseName(fileEdit.path)}`;
    const status = readToolActivityStatus(update.update);
    // A failed edit's text content is the agent's reason.
    const failure = status === "failed"
      ? readToolOutput(update.update)
      : undefined;
    return {
      type: "activity",
      id,
      createdAt,
      summary: label,
      ...(status ? { status } : {}),
      details: [
        {
          id: detailId,
          kind: "write",
          label,
          path: fileEdit.path,
          ...(status ? { status } : {}),
          ...(fileEdit.fileDiff ? { fileDiff: fileEdit.fileDiff } : {}),
          ...(failure
            ? {
                command: {
                  displayCommand: label,
                  source: "tool" as const,
                  output: failure,
                },
              }
            : {}),
        },
      ],
    };
  }
  const rawCommand = readAcpToolCommand(update.update);
  const description = rawCommand
    ? readAcpToolDescription(update.update)
    : undefined;
  const invocation = readAcpToolInvocation(update.update, followsTitleScript);
  const mcpToolName = readAcpMcpToolName(update.update);
  const mcpToolLabel = readAcpMcpToolLabel(update.update);
  const displayCommand = rawCommand ?? invocation;
  const titleText = unwrapAutomaticAcpTitle(readString(update.update, "title"));
  const titleCandidate =
    (fileEditOptions?.antigravity && providerTool?.name === "schedule" ? providerTool.label : undefined) ??
    mcpToolLabel ??
    description ??
    titleText ??
    readString(update.update, "name") ??
    readString(update.update, "kind") ??
    kind.replaceAll("_", " ");
  // An internal tool name is a placeholder; the agent's display name for the
  // tool reads better until a descriptive title arrives.
  const labelCandidate =
    providerTool?.label && sameLabel(titleCandidate, providerTool.name)
      ? providerTool.label
      : titleCandidate;
  const formatAsCommand = !fileRead && !webFetchUrl && displayCommand
    && (
      isGenericShellToolTitle(labelCandidate)
      || (followsTitleScript && isGenericActivityLabel(labelCandidate))
      || commandTitleMatchesInvocation(labelCandidate, displayCommand)
    );
  // PwrAgent still owns provider-specific command extraction and completion
  // merges. Give the kit the explicit shell invocation after title selection.
  const kitShell = replayKit && formatAsCommand && rawCommand
    ? normalizedToolCallToReplayDetail(replayKit.toolCallFromUpdate({
        kind: "execute",
        title: "Bash",
        command: rawCommand,
      }, kind, update.sessionId))
    : undefined;
  const label = fileRead
    ? fileRead.label
    : webFetchUrl
      ? `Fetched ${webFetchUrl}`
      : formatAsCommand
        ? kitShell?.label ?? formatCommandLabel(displayCommand)
        : labelCandidate;
  const status = readToolActivityStatus(update.update);
  const path =
    fileRead?.path
    ?? readString(update.update, "path")
    ?? readFirstLocationPath(update.update);
  const output = readToolOutput(update.update);
  const exitCode = readNumber(update.update, "exitCode");
  const cwd = readString(update.update, "cwd");
  const detailKind = rawCommand
    ? "command"
    : webFetchUrl || fileRead
      ? "read"
      : toolDetailKind(readString(update.update, "kind"), path);
  const images = extractAcpToolImageParts(update.update, label);

  return {
    type: "activity",
    id,
    createdAt,
    summary: label,
    status,
    details: [
      {
        id: detailId,
        kind: detailKind,
        label,
        path,
        ...(images.length > 0 ? { images } : {}),
        command:
          displayCommand || output !== undefined || exitCode !== undefined
            ? {
                displayCommand:
                  kitShell?.command?.displayCommand
                  ?? displayCommand
                  ?? (fileRead ? fileRead.path : label),
                rawCommand:
                  kitShell?.command?.rawCommand
                  ?? rawCommand
                  ?? mcpToolName
                  ?? (fileRead
                    ? (fileRead.action === "listFiles" ? "list_dir" : "read_file")
                    : undefined),
                ...(!(kitShell?.command?.rawCommand ?? rawCommand)
                  && (invocation || fileRead || mcpToolName)
                  ? { source: "tool" as const }
                  : {}),
                ...(cwd ? { cwd } : {}),
                output,
                exitCode,
              }
            : undefined,
      },
    ],
  };
}

/** The status an update reports, or undefined when it reports none. */
function readToolActivityStatus(
  record: Record<string, unknown>,
): AppServerThreadActivityEntry["status"] {
  const status = readString(record, "status");
  return status === "completed"
    || status === "failed"
    || status === "cancelled"
    || status === "in_progress"
    ? status
    : status === "pending"
      ? "in_progress"
      : undefined;
}

function sameLabel(value: string, other: string | undefined): boolean {
  return other !== undefined && value.toLowerCase() === other.toLowerCase();
}

/**
 * Whether a label only names the tool, by its internal name or its display
 * name, so that any descriptive title an update brings should replace it.
 */
function isProviderToolPlaceholder(
  label: string,
  providerTool: AcpProviderTool,
): boolean {
  return sameLabel(label, providerTool.name) || sameLabel(label, providerTool.label);
}

function normalizeToolActivityStatus(
  status: string | undefined,
): AppServerThreadActivityEntry["status"] {
  return status === "completed"
    || status === "failed"
    || status === "cancelled"
    || status === "in_progress"
    ? status
    : "in_progress";
}

function mergeActivity(
  existing: AppServerThreadActivityEntry,
  incoming: AppServerThreadActivityEntry,
  isPlaceholderLabel: (label: string) => boolean = () => false,
  preferredLabel?: string,
): AppServerThreadActivityEntry {
  const status = incoming.status ?? existing.status;
  const fileEditGainedPath = incoming.details[0]?.kind === "write"
    && Boolean(incoming.details[0].path) && !existing.details[0]?.path;
  const updatedScript = readUpdatedAcpScript(existing.details[0]?.command, incoming.details[0]?.command);
  const details = mergeActivityEntryDetails(
    existing.details,
    incoming.details,
    isPlaceholderLabel,
    preferredLabel,
  )
    .map((detail) => ({
      ...detail,
      label: settledSearchLabel(detail.label, status),
      ...(detail.kind === "write" && detail.path && status ? { status } : {}),
    }));
  return {
    ...existing,
    createdAt: existing.createdAt ?? incoming.createdAt,
    summary: settledSearchLabel(
      fileEditGainedPath || updatedScript || incoming.summary === preferredLabel
        ? incoming.summary
        : preferSpecificLabel(existing.summary, incoming.summary, isPlaceholderLabel),
      status,
    ),
    status,
    details,
  };
}

function settledSearchLabel(
  label: string,
  status: AppServerThreadActivityEntry["status"],
): string {
  if (status === "in_progress" || status === undefined) {
    return label;
  }
  if (
    status === "failed"
    && /^Sub-agent(?::|\b)/u.test(label)
    && !label.startsWith("Sub-agent failed")
    && !label.startsWith("Sub-agent cancelled")
  ) {
    return label.replace(/^Sub-agent\b/u, "Sub-agent failed");
  }
  if (
    status === "cancelled"
    && /^Sub-agent(?::|\b)/u.test(label)
    && !label.startsWith("Sub-agent failed")
    && !label.startsWith("Sub-agent cancelled")
  ) {
    return label.replace(/^Sub-agent\b/u, "Sub-agent cancelled");
  }
  return label
    .replace(/^Searching code\b/u, "Searched code")
    .replace(/^Searching Web\b/u, "Searched Web");
}

function mergeActivityEntryDetails(
  existing: AppServerThreadActivityEntry["details"],
  incoming: AppServerThreadActivityEntry["details"],
  isPlaceholderLabel: (label: string) => boolean,
  preferredLabel?: string,
): AppServerThreadActivityEntry["details"] {
  const merged = [...existing];
  for (const incomingDetail of incoming) {
    const existingIndex = merged.findIndex(
      (detail) => detail.id === incomingDetail.id,
    );
    if (existingIndex < 0) {
      merged.push(incomingDetail);
      continue;
    }
    const existingDetail = merged[existingIndex];
    if (!existingDetail) {
      continue;
    }
    if (incomingDetail.kind === "write" && incomingDetail.path && !existingDetail.path) {
      merged[existingIndex] = incomingDetail;
      continue;
    }
    const existingCommand = existingDetail.command;
    const incomingCommand = incomingDetail.command;
    const updatedScript = readUpdatedAcpScript(existingCommand, incomingCommand);
    const expandedToolInvocation = readExpandedToolInvocation(existingCommand, incomingCommand);
    merged[existingIndex] = {
      ...existingDetail,
      ...incomingDetail,
      kind:
        isWeakLabel(incomingDetail.label, isPlaceholderLabel)
        && !isWeakLabel(existingDetail.label, isPlaceholderLabel)
          ? existingDetail.kind
          : incomingDetail.kind,
      label: updatedScript || incomingDetail.label === preferredLabel
        ? incomingDetail.label
        : preferSpecificLabel(existingDetail.label, incomingDetail.label, isPlaceholderLabel),
      path: incomingDetail.path ?? existingDetail.path,
      command:
        existingCommand || incomingCommand
          ? {
              displayCommand:
                updatedScript?.displayCommand
                ?? expandedToolInvocation
                ?? preferSpecificCommand(
                  existingCommand?.displayCommand,
                  incomingCommand?.displayCommand,
                )
                ?? preferSpecificLabel(existingDetail.label, incomingDetail.label),
              rawCommand:
                preferSpecificCommand(
                  existingCommand?.rawCommand,
                  incomingCommand?.rawCommand,
                ),
              source:
                incomingCommand?.source !== "tool"
                && incomingCommand?.rawCommand
                && existingCommand?.source === "tool"
                  ? "shell"
                  : incomingCommand?.source ?? existingCommand?.source,
              output:
                incomingCommand?.output ?? existingCommand?.output,
              exitCode:
                incomingCommand?.exitCode ?? existingCommand?.exitCode,
              durationMs:
                incomingCommand?.durationMs ?? existingCommand?.durationMs,
              cwd:
                incomingCommand?.cwd ?? existingCommand?.cwd,
            }
          : undefined,
      fileDiff: incomingDetail.fileDiff ?? existingDetail.fileDiff,
      ...(() => {
        const mergedImages = mergeActivityDetailImages(existingDetail.images, incomingDetail.images);
        return mergedImages?.length ? { images: mergedImages } : {};
      })(),
    };
  }
  return merged;
}

const seenActivityDetailImageUrls = new WeakMap<AppServerThreadImagePart[], Set<string>>();

function mergeActivityDetailImages(
  existing: AppServerThreadImagePart[] | undefined,
  incoming: AppServerThreadImagePart[] | undefined,
): AppServerThreadImagePart[] | undefined {
  if (!incoming?.length) {
    return existing?.length ? existing : undefined;
  }
  if (!existing?.length) {
    const seen = new Set<string>();
    const combined: AppServerThreadImagePart[] = [];
    for (const image of incoming) {
      if (seen.has(image.url)) {
        continue;
      }
      seen.add(image.url);
      combined.push(image);
    }
    seenActivityDetailImageUrls.set(combined, seen);
    return combined;
  }
  let seen = seenActivityDetailImageUrls.get(existing);
  if (!seen) {
    seen = new Set(existing.map((image) => image.url));
    seenActivityDetailImageUrls.set(existing, seen);
  }
  let appended = false;
  for (const image of incoming) {
    if (seen.has(image.url)) {
      continue;
    }
    seen.add(image.url);
    existing.push(image);
    appended = true;
  }
  return appended ? existing : existing;
}

const seenMessagePartImageUrls = new WeakMap<AppServerThreadMessagePart[], Set<string>>();

function initialMessageChunkParts(
  text: string,
  parts: AppServerThreadMessagePart[] | undefined,
): AppServerThreadMessagePart[] | undefined {
  if (!parts?.length) {
    return undefined;
  }
  const initial: AppServerThreadMessagePart[] =
    text && !parts.some((part) => part.type === "text")
      ? [{ type: "text", text }, ...parts]
      : parts.map((part) => (part.type === "text" ? { ...part } : part));
  return initial;
}

function mergeMessageChunkParts(
  existingParts: AppServerThreadMessagePart[] | undefined,
  nextText: string,
  incomingParts: AppServerThreadMessagePart[] | undefined,
): AppServerThreadMessagePart[] | undefined {
  if (!existingParts?.length && !incomingParts?.length) {
    return undefined;
  }
  if (existingParts?.length && !incomingParts?.length) {
    // Fast path for streaming text deltas after an image part: update the
    // leading text part in O(1) instead of rebuilding a Set and array per chunk.
    const first = existingParts[0];
    if (first?.type === "text") {
      first.text = nextText;
      return existingParts;
    }
    if (nextText) {
      const next: AppServerThreadMessagePart[] = [{ type: "text", text: nextText }, ...existingParts];
      const seen = seenMessagePartImageUrls.get(existingParts);
      if (seen) {
        seenMessagePartImageUrls.set(next, seen);
      }
      return next;
    }
    return existingParts;
  }
  if (!existingParts?.length) {
    const seen = new Set<string>();
    const nonText: AppServerThreadMessagePart[] = [];
    for (const part of incomingParts ?? []) {
      if (part.type === "text") {
        continue;
      }
      if (part.type === "image") {
        if (seen.has(part.url)) {
          continue;
        }
        seen.add(part.url);
      }
      nonText.push(part);
    }
    if (nonText.length === 0) {
      return undefined;
    }
    const created: AppServerThreadMessagePart[] = [
      ...(nextText ? [{ type: "text" as const, text: nextText }] : []),
      ...nonText,
    ];
    seenMessagePartImageUrls.set(created, seen);
    return created;
  }

  let seen = seenMessagePartImageUrls.get(existingParts);
  if (!seen) {
    seen = new Set<string>();
    for (const part of existingParts) {
      if (part.type === "image") {
        seen.add(part.url);
      }
    }
    seenMessagePartImageUrls.set(existingParts, seen);
  }
  let target = existingParts;
  const first = target[0];
  if (first?.type === "text") {
    first.text = nextText;
  } else if (nextText) {
    target = [{ type: "text", text: nextText }, ...target];
    seenMessagePartImageUrls.set(target, seen);
  }
  for (const part of incomingParts ?? []) {
    if (part.type === "text") {
      continue;
    }
    if (part.type === "image") {
      if (seen.has(part.url)) {
        continue;
      }
      seen.add(part.url);
    }
    target.push(part);
  }
  return target;
}

function preferSpecificLabel(
  existing: string,
  incoming: string,
  isPlaceholderLabel: (label: string) => boolean = () => false,
): string {
  if (
    existing.toLowerCase().startsWith("searching web")
    && incoming.toLowerCase().startsWith("searched web")
  ) {
    return incoming;
  }
  if (!isWeakLabel(existing, isPlaceholderLabel) || !incoming) {
    return existing || incoming;
  }
  // A weak label gives way to a descriptive title, never to another
  // placeholder or generic word such as "tool call update".
  return isWeakLabel(incoming, isPlaceholderLabel)
    ? existing
    : incoming;
}

function isWeakLabel(
  value: string,
  isPlaceholderLabel: (label: string) => boolean,
): boolean {
  return isGenericActivityLabel(value) || isPlaceholderLabel(value);
}

function isGenericActivityLabel(value: string): boolean {
  const lower = value.toLowerCase();
  if (
    /^run\s+mcp_[a-z0-9_-]+$/u.test(lower)
    || lower === "mcp_pwragent_call_pwragent_tool"
    || lower === "mcp_pwragent_call_mcp_tool"
  ) {
    return true;
  }
  return new Set([
    "bash",
    "shell",
    "sh",
    "zsh",
    "execute",
    "read",
    "read_file",
    "write",
    "search",
    "web_search",
    "x_search",
    "list",
    "list_dir",
    "tool call",
    "tool_call",
    "use_tool",
    "tool call update",
    "tool_call_update",
    "searching web",
  ]).has(lower);
}

function readExpandedToolInvocation(
  existing: AppServerThreadCommandDetail | undefined,
  incoming: AppServerThreadCommandDetail | undefined,
): string | undefined {
  if (
    existing?.source === "tool"
    && incoming?.source === "tool"
    && existing.rawCommand
    && existing.displayCommand === existing.rawCommand
    && incoming.displayCommand.startsWith(`${existing.rawCommand}\n`)
  ) {
    return incoming.displayCommand;
  }
  return undefined;
}

function isTitleOnlyAcpScript(command: AppServerThreadCommandDetail | undefined): boolean {
  return command?.source === "tool" && !command.rawCommand && /[\r\n]/.test(command.displayCommand);
}

function readUpdatedAcpScript(
  existing: AppServerThreadCommandDetail | undefined,
  incoming: AppServerThreadCommandDetail | undefined,
): AppServerThreadCommandDetail | undefined {
  // An output-only update has a fallback display label, with neither a command nor an invocation.
  return isTitleOnlyAcpScript(existing) && (incoming?.source === "tool" || incoming?.rawCommand)
    ? incoming
    : undefined;
}

function preferSpecificCommand(
  existing: string | undefined,
  incoming: string | undefined,
): string | undefined {
  if (!existing || isGenericShellToolTitle(existing)) {
    return incoming ?? existing;
  }
  return existing;
}

function toolDetailKind(
  toolKind: string | undefined,
  path: string | undefined,
): AppServerThreadActivityEntry["details"][number]["kind"] {
  if (toolKind === "write" || toolKind === "edit") {
    return "write";
  }
  if (toolKind === "execute" || toolKind === "exec" || toolKind === "shell") {
    return "command";
  }
  if (toolKind === "read" || toolKind === "search" || toolKind === "list") {
    return "read";
  }
  return path ? "read" : "command";
}

type AcpSubAgentState = {
  createdAt: number;
  description?: string;
  type?: string;
  model?: string;
  toolCalls?: number;
  tokens?: number;
  durationMs?: number;
  status?: "completed" | "failed";
};

function imageDroppedActivity(
  update: AcpSessionUpdate,
  createdAt: number,
): AppServerThreadActivityEntry {
  const notes = Array.isArray(update.update.notes)
    ? update.update.notes.filter(
      (note): note is string => typeof note === "string" && note.trim() !== "",
    )
    : [];
  // Two reports in one millisecond must not merge, but re-applying the same
  // update must still land on its own row.
  const eventId = readString(asRecord(update.update._meta) ?? {}, "eventId");
  const id = `acp-image-dropped:${update.sessionId}:${createdAt}:${
    eventId ?? JSON.stringify(notes)
  }`;
  return {
    type: "activity",
    id,
    createdAt,
    summary: notes.length > 1 ? "Images not sent" : "Image not sent",
    tone: "warning",
    details: (notes.length ? notes : ["The agent provider dropped an image."])
      .map((note, index) => ({
        id: `${id}:${index}`,
        kind: "read" as const,
        label: note,
      })),
  };
}

function formatCount(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function unknownActivity(
  update: AcpSessionUpdate,
  kind: string,
  createdAt: number,
): AppServerThreadActivityEntry {
  // The kind is part of the identity, not just the summary. Two different
  // unrecognized kinds in the same millisecond used to collide on this id, and
  // upsertActivity merges rather than appends — so the second kind's name was
  // dropped and the breadcrumb reported only the first. Re-applying the same
  // update still dedupes, which is what the id is for.
  const id = `unknown:${update.sessionId}:${createdAt}:${kind}`;
  return {
    type: "activity",
    id,
    createdAt,
    summary: `ACP update: ${kind}`,
    details: [
      {
        id: `${id}:detail`,
        kind: "read",
        label: "Unknown ACP session update",
      },
    ],
  };
}
