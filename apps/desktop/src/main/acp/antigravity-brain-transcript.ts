import { realpathSync } from "node:fs";
import { realpath, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { replayTail, tailDigest, type TailRequest, type TailResult } from "@pwragent/owner-core/history-tail";
import type {
  AppServerThreadEntry,
  AppServerThreadReplay,
  AppServerThreadStatus,
  AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  mintEntryCursorPagination,
  nextThreadReplayTurn,
  pageThreadReplay,
} from "@pwragent/shared/thread-replay-paging";
import { isOverlayOwnedTranscriptEntry } from "../app-server/overlay-transcript-entries.js";
import { openSafeRegularFile } from "../host-path-safety.js";
import { ACP_DIFF_WINDOW_START_LINE_META_KEY } from "./acp-file-diff-window.js";
import { ACP_UNSENT_IMAGE_PLACEHOLDER } from "./acp-image-input.js";
import type { AcpLaunchDescriptor } from "./acp-launch-descriptor.js";
import {
  isAcpClientTerminalSnapshot,
  isPwrAgentSyntheticAcpUpdate,
  usesAntigravityProviderHistory,
  type AcpRolloutRecord,
} from "./acp-rollout-store.js";
import {
  AcpSessionReplayNormalizer,
  acpReplayPromptTextDigest,
  acpSessionReplayNormalizerOptions,
  inferAcpReplayTurns,
  readAcpReplayPromptIdentity,
  readAcpToolCallId,
  readAcpUpdateTimestamp,
  type AcpReplayKit,
  type AcpReplayPromptIdentity,
  type AcpReplayTurnOutcome,
} from "./acp-session-normalizer.js";
import {
  ACP_SYNTHETIC_ARCHIVE_POSITIONS,
  ACP_WORKSPACE_HISTORY_URI,
  acpWorkspaceHistory,
  addAcpSyntheticArchivePositions,
  mergeAcpSyntheticHistory,
  prependAcpWorkspaceHistory,
} from "./acp-workspace-history.js";

const SAFE_BRAIN_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const BRAIN_TRANSCRIPT_FILENAME = "transcript_full.jsonl";
/** Chunk size for async forward and backward reads; keeps the event loop responsive on 50+ MB files. */
export const ANTIGRAVITY_BRAIN_READ_CHUNK_BYTES = 256 * 1024;
const MAX_BRAIN_TOOL_OUTPUT_CHARS = 512 * 1024;
const MAX_CACHED_BRAIN_SESSIONS = 8;
const MAX_CACHED_PAGES_PER_SESSION = 4;
const MAX_CACHED_FULL_REPLAY_BYTES = 8n * 1024n * 1024n;
const MAX_PROMPT_ALIGNMENT_TIME_DIFF_MS = 15_000;
const BRAIN_TAIL_PAGE_PREFIX = "brain:";

const NON_DEFAULT_DIR_FLAGS = new Set([
  "--app_data_dir",
  "--app-data-dir",
  "--gemini-dir",
  "--gemini_dir",
  "--cli_dir_name",
  "--cli-dir-name",
]);

const NON_DEFAULT_ENV_KEYS = [
  "GEMINI_HOME",
  "GEMINI_CLI_HOME",
  "ANTIGRAVITY_APP_DATA_DIR",
  "AGY_APP_DATA_DIR",
] as const;

const RECOGNIZED_STEP_TYPES = new Set([
  "USER_INPUT",
  "PLANNER_RESPONSE",
  "GENERIC",
  "SYSTEM_MESSAGE",
  "CHECKPOINT",
  "ERROR_MESSAGE",
]);

const INLINE_IMAGE_ANNOTATION_PATTERN =
  /\[Local image: [^\r\n\]]+\]|\[Image attached: [^\r\n\]]+\. This model cannot view images; ask the operator to describe it\.\]/gu;

const EDIT_START_LINE_PATTERN = /\bstarting at line (\d+)\b/i;
const COMMAND_EXIT_CODE_PATTERN = /^Command exited with code (-?\d+)\./m;

export type AntigravityBrainToolCall = {
  name: string;
  args?: Record<string, unknown>;
};

export type AntigravityBrainMedia = {
  mimeType?: string;
  uri: string;
};

export type AntigravityBrainStep = {
  stepIndex?: number;
  byteOffset: number;
  source?: string;
  type: "USER_INPUT" | "PLANNER_RESPONSE" | "GENERIC" | "SYSTEM_MESSAGE" | "CHECKPOINT" | "ERROR_MESSAGE";
  status?: string;
  createdAt?: number;
  content?: string;
  thinking?: string;
  toolCalls?: AntigravityBrainToolCall[];
  exitCode?: number;
  error?: string;
  model?: string;
  media?: AntigravityBrainMedia[];
};

export type AntigravityBrainReadStats = {
  fileSizeBytes: number;
  bytesRead: number;
  stepsParsed: number;
  cacheHit: boolean;
  sliced: boolean;
};

export type AntigravityBrainPageResult = {
  replay: AppServerThreadReplay;
  /** The turn immediately following `before`, for cross-thread correspondence bounds. */
  followingTurn?: AppServerThreadTurnMetadata;
  stats: AntigravityBrainReadStats;
};

export type AntigravityTerminalSnapshot = {
  toolCallId: string;
  receivedAt: number;
  update: Record<string, unknown>;
};

export type AntigravityRolloutOverlayState = {
  currentRecords: AcpRolloutRecord[];
  previousWorkspace?: AppServerThreadReplay;
  replayPrompts: AcpReplayPromptIdentity[];
  localUpdates: AcpRolloutRecord[];
  turnOutcomes: Map<string, AcpReplayTurnOutcome>;
  terminalSnapshots: AntigravityTerminalSnapshot[];
  syntheticRecords: AcpRolloutRecord[];
  hasProviderOnlyTurns: boolean;
  hasMetadataOnlyPromptRecords: boolean;
  hasTranscriptHistory: boolean;
  hadAssistantOutput: boolean;
  steerDigests: Set<string>;
};

type BrainFileStat = {
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
};

type UserBoundaryRecord = {
  byteOffset: number;
  stepIndex?: number;
  createdAt?: number;
  textDigest: string;
  isSteerCandidate: boolean;
};

type CursorOffsetAnchor = {
  byteOffset: number;
  firstCreatedAt?: number;
  nextTurn?: AppServerThreadTurnMetadata;
};

type CachedBrainPage = {
  replay: AppServerThreadReplay;
  followingTurn?: AppServerThreadTurnMetadata;
  fileSizeBytes: number;
  sliced: boolean;
};

type CachedTailSlice = {
  startOffset: number;
  endOffset: number;
  entries: AppServerThreadEntry[];
  hasEarlierBytes: boolean;
  hasPreviousWorkspacePage: boolean;
  firstProviderCreatedAt?: number;
  fileSizeBytes: number;
};

type CachedBrainSession = {
  stat: BrainFileStat;
  overlayCut: string;
  cwd?: string;
  workspaceAgentSessionId?: string;
  cursorToOffset: Map<string, CursorOffsetAnchor>;
  pages: Map<string, CachedBrainPage>;
  tailSlices: Map<string, CachedTailSlice>;
  fullReplay?: AppServerThreadReplay;
};

type InFlightBrainPage = {
  controller: AbortController;
  promise: Promise<AntigravityBrainPageResult | undefined>;
  readers: number;
  settled: boolean;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function readUpdateKind(update: Record<string, unknown>): string | undefined {
  const kind = update.sessionUpdate ?? update.session_update ?? update.kind ?? update.type;
  return typeof kind === "string" ? kind : undefined;
}

function isInsideCanonicalRoot(candidatePath: string, canonicalRoot: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function sameBrainStat(left: BrainFileStat, right: BrainFileStat): boolean {
  return left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

/**
 * Returns the default home directory containing `.gemini/antigravity-cli/brain`
 * when the Antigravity launch configuration uses standard storage, or
 * `undefined` when `--app_data_dir`, `--gemini-dir`, `--cli_dir_name`, or
 * custom storage environment variables point elsewhere.
 */
export function resolveDefaultAntigravityBrainHomeDir(params: {
  launchDescriptor?: Pick<AcpLaunchDescriptor, "args" | "env">;
  homeDir?: string;
  processEnv?: NodeJS.ProcessEnv;
}): string | undefined {
  const args = params.launchDescriptor?.args ?? [];
  for (const arg of args) {
    const eqIndex = arg.indexOf("=");
    const flag = eqIndex >= 0 ? arg.slice(0, eqIndex) : arg;
    if (NON_DEFAULT_DIR_FLAGS.has(flag)) {
      return undefined;
    }
  }
  const launchEnv = params.launchDescriptor?.env;
  const processEnv = params.processEnv ?? process.env;
  const resolvedHome =
    readTrimmedString(params.homeDir)
    ?? readTrimmedString(processEnv.HOME)
    ?? readTrimmedString(processEnv.USERPROFILE)
    ?? os.homedir();
  const launchHome =
    readTrimmedString(launchEnv?.HOME)
    ?? readTrimmedString(launchEnv?.USERPROFILE);
  if (launchHome && path.resolve(launchHome) !== path.resolve(resolvedHome)) {
    return undefined;
  }

  const defaultAppDataDir = path.resolve(resolvedHome, ".gemini", "antigravity-cli");
  const defaultGeminiDir = path.resolve(resolvedHome, ".gemini");
  const isNonDefaultStorageEnv = (key: string, value: string | undefined): boolean => {
    const trimmed = readTrimmedString(value);
    if (!trimmed) return false;
    const resolved = path.resolve(trimmed);
    if (key === "ANTIGRAVITY_APP_DATA_DIR" || key === "AGY_APP_DATA_DIR") {
      return resolved !== defaultAppDataDir;
    }
    if (key === "GEMINI_HOME" || key === "GEMINI_CLI_HOME") {
      return resolved !== defaultGeminiDir;
    }
    return true;
  };
  for (const key of NON_DEFAULT_ENV_KEYS) {
    if (isNonDefaultStorageEnv(key, launchEnv?.[key])) {
      return undefined;
    }
    if (!params.homeDir && isNonDefaultStorageEnv(key, processEnv[key])) {
      return undefined;
    }
  }
  return resolvedHome;
}

/** Parses one JSONL line from Antigravity's `transcript_full.jsonl`. */
export function parseAntigravityBrainStepLine(
  line: string,
  byteOffset: number,
): { recognized: true; step: AntigravityBrainStep } | { recognized: false } {
  const trimmed = line.trim();
  if (!trimmed) return { recognized: false };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { recognized: false };
  }
  const record = asRecord(parsed);
  if (!record || typeof record.type !== "string" || !RECOGNIZED_STEP_TYPES.has(record.type)) {
    return { recognized: false };
  }
  const rawToolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : undefined;
  const toolCalls = rawToolCalls?.flatMap((raw): AntigravityBrainToolCall[] => {
    const call = asRecord(raw);
    const name = readTrimmedString(call?.name);
    if (!name) return [];
    const args = asRecord(call?.args);
    return [{ name, ...(args ? { args } : {}) }];
  });
  const rawMedia = Array.isArray(record.media) ? record.media : undefined;
  const media = rawMedia?.flatMap((raw): AntigravityBrainMedia[] => {
    const item = asRecord(raw);
    const uri = readTrimmedString(item?.uri);
    if (!uri) return [];
    const mimeType = readTrimmedString(item?.mime_type ?? item?.mimeType);
    return [{ uri, ...(mimeType ? { mimeType } : {}) }];
  });
  const rawStepIndex = record.step_index;
  const stepIndex =
    typeof rawStepIndex === "number" && Number.isInteger(rawStepIndex) && rawStepIndex >= 0
      ? rawStepIndex
      : undefined;
  const createdAtRaw = typeof record.created_at === "string" ? Date.parse(record.created_at) : Number.NaN;
  const createdAt = Number.isFinite(createdAtRaw) ? createdAtRaw : undefined;
  return {
    recognized: true,
    step: {
      ...(stepIndex !== undefined ? { stepIndex } : {}),
      byteOffset,
      ...(typeof record.source === "string" ? { source: record.source } : {}),
      type: record.type as AntigravityBrainStep["type"],
      ...(typeof record.status === "string" ? { status: record.status } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(typeof record.content === "string" ? { content: record.content } : {}),
      ...(typeof record.thinking === "string" ? { thinking: record.thinking } : {}),
      ...(toolCalls && toolCalls.length > 0 ? { toolCalls } : {}),
      ...(typeof record.exit_code === "number" && Number.isFinite(record.exit_code)
        ? { exitCode: record.exit_code }
        : {}),
      ...(typeof record.error === "string" ? { error: record.error } : {}),
      ...(typeof record.model === "string" ? { model: record.model } : {}),
      ...(media && media.length > 0 ? { media } : {}),
    },
  };
}

/**
 * Extracts the user-authored text chunks and synthetic image annotations from
 * an Antigravity `USER_INPUT` step's `<USER_REQUEST>...</USER_REQUEST>` envelope.
 */
export function extractAntigravityUserInputParts(content: string): {
  primaryText: string;
  annotations: string[];
} {
  let body = content;
  const openTag = "<USER_REQUEST>";
  const closeTag = "</USER_REQUEST>";
  const openIndex = content.indexOf(openTag);
  if (openIndex >= 0) {
    let start = openIndex + openTag.length;
    if (content[start] === "\r" && content[start + 1] === "\n") start += 2;
    else if (content[start] === "\n") start += 1;

    const metaIndex = findFirstMetadataEnvelopeIndex(content, start);
    const searchEnd = metaIndex >= 0 ? metaIndex : content.length;
    const closeIndex = content.lastIndexOf(closeTag, searchEnd);
    if (closeIndex >= start) {
      let end = closeIndex;
      if (end > start && content[end - 1] === "\n") {
        end -= 1;
        if (end > start && content[end - 1] === "\r") end -= 1;
      }
      body = content.slice(start, end);
    }
  }

  // Strip embedded workspace continuation context resource blocks so prompt
  // text digests match PwrAgent's recorded local user prompt.
  const workspaceMarker = `Content of ${ACP_WORKSPACE_HISTORY_URI}:\n`;
  const workspaceIndex = body.indexOf(workspaceMarker);
  if (workspaceIndex >= 0) {
    body = body.slice(0, workspaceIndex).trimEnd();
  }

  // Antigravity concatenates separate ACP text blocks (such as
  // `[Local image: foo.png]`) directly into `<USER_REQUEST>` without inserting
  // newlines. Split them back into separate annotation blocks outside code fences.
  const annotations: string[] = [];
  const cleanedLines: string[] = [];
  let insideFence = false;
  for (const rawLine of body.split(/\r?\n/u)) {
    if (/^\s*```/u.test(rawLine)) {
      insideFence = !insideFence;
      cleanedLines.push(rawLine);
      continue;
    }
    if (insideFence) {
      cleanedLines.push(rawLine);
      continue;
    }
    if (rawLine.trim() === ACP_UNSENT_IMAGE_PLACEHOLDER) {
      continue;
    }
    INLINE_IMAGE_ANNOTATION_PATTERN.lastIndex = 0;
    let remaining = "";
    let lastIndex = 0;
    let matchedAny = false;
    for (const match of rawLine.matchAll(INLINE_IMAGE_ANNOTATION_PATTERN)) {
      matchedAny = true;
      remaining += rawLine.slice(lastIndex, match.index);
      annotations.push(match[0]);
      lastIndex = (match.index ?? 0) + match[0].length;
    }
    if (!matchedAny) {
      cleanedLines.push(rawLine);
    } else {
      remaining += rawLine.slice(lastIndex);
      if (remaining.length > 0) {
        cleanedLines.push(remaining);
      }
    }
  }

  return {
    primaryText: cleanedLines.join("\n"),
    annotations,
  };
}

function findFirstMetadataEnvelopeIndex(content: string, fromIndex: number): number {
  let earliest = -1;
  for (const tag of ["<ADDITIONAL_METADATA>", "<USER_SETTINGS_CHANGE>"]) {
    const index = content.indexOf(tag, fromIndex);
    if (index >= 0 && (earliest < 0 || index < earliest)) {
      earliest = index;
    }
  }
  return earliest;
}

function stripLeadingBrainTimestamps(content: string): string {
  return content.replace(/^(?:(?:Created At|Completed At):[^\r\n]*\r?\n)+/u, "");
}

function truncateToolOutput(output: string): string {
  if (output.length <= MAX_BRAIN_TOOL_OUTPUT_CHARS) {
    return output;
  }
  return `${output.slice(0, MAX_BRAIN_TOOL_OUTPUT_CHARS)}\n\n[Output truncated at ${MAX_BRAIN_TOOL_OUTPUT_CHARS.toLocaleString("en-US")} characters]`;
}

function readToolFilePath(args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  return (
    readTrimmedString(args.Path)
    ?? readTrimmedString(args.path)
    ?? readTrimmedString(args.file_path)
    ?? readTrimmedString(args.filePath)
    ?? readTrimmedString(args.target_file)
    ?? readTrimmedString(args.DirectoryPath)
    ?? readTrimmedString(args.directory_path)
    ?? readTrimmedString(args.target_directory)
  );
}

function buildToolCallBaseUpdate(
  toolCallId: string,
  call: AntigravityBrainToolCall,
): Record<string, unknown> {
  const args = call.args ?? {};
  const filePath = readToolFilePath(call.args);
  switch (call.name) {
    case "run_command": {
      const commandLine = readTrimmedString(args.CommandLine ?? args.command);
      return {
        toolCallId,
        name: "run_command",
        kind: "execute",
        title: commandLine ?? "Run command",
        args,
        rawInput: args,
      };
    }
    case "read_file":
      return {
        toolCallId,
        name: "read_file",
        kind: "read",
        title: filePath ? `File ${filePath}` : "read_file",
        ...(filePath ? { locations: [{ path: filePath }] } : {}),
        args,
        rawInput: args,
      };
    case "list_dir":
      return {
        toolCallId,
        name: "list_dir",
        kind: "read",
        title: filePath ? `List ${filePath}` : "list_dir",
        ...(filePath ? { locations: [{ path: filePath }] } : {}),
        args,
        rawInput: args,
      };
    case "edit_file":
    case "write_file":
      return {
        toolCallId,
        name: call.name,
        kind: "edit",
        title: filePath ? `File ${filePath}` : call.name,
        ...(filePath ? { locations: [{ path: filePath }] } : {}),
        args,
        rawInput: args,
      };
    case "call_mcp_tool": {
      const targetTool = readTrimmedString(args.ToolName ?? args.toolName);
      return {
        toolCallId,
        name: "call_mcp_tool",
        kind: "execute",
        title: targetTool ? `MCP Tool ${targetTool}` : "Run call_mcp_tool",
        args,
        rawInput: args,
      };
    }
    case "search_web": {
      const query = readTrimmedString(args.query);
      return {
        toolCallId,
        name: "search_web",
        kind: "search",
        title: query ?? "Search web",
        args,
        rawInput: args,
      };
    }
    default:
      return {
        toolCallId,
        name: call.name,
        kind: "other",
        title: `Run ${call.name}`,
        ...(filePath ? { locations: [{ path: filePath }] } : {}),
        args,
        rawInput: args,
      };
  }
}

function buildToolCompletionUpdate(params: {
  toolCallId: string;
  call: AntigravityBrainToolCall;
  result: AntigravityBrainStep;
}): Record<string, unknown> {
  const { toolCallId, call, result } = params;
  const base = buildToolCallBaseUpdate(toolCallId, call);
  const strippedContent = result.content ? stripLeadingBrainTimestamps(result.content) : "";
  const parsedExitCode =
    result.exitCode !== undefined
      ? result.exitCode
      : call.name === "run_command"
        ? (() => {
            const match = COMMAND_EXIT_CODE_PATTERN.exec(strippedContent);
            if (!match) return undefined;
            const parsed = Number.parseInt(match[1]!, 10);
            return Number.isSafeInteger(parsed) ? parsed : undefined;
          })()
        : undefined;

  const normalizedStatus = result.status?.trim().toUpperCase();
  let status: "in_progress" | "completed" | "failed" | "cancelled";
  if (
    normalizedStatus === "RUNNING"
    || normalizedStatus === "PENDING"
    || normalizedStatus === "IN_PROGRESS"
    || normalizedStatus === "WAITING"
  ) {
    status = "in_progress";
  } else if (normalizedStatus === "CANCELLED" || normalizedStatus === "CANCELED") {
    status = "cancelled";
  } else if (
    normalizedStatus === "ERROR"
    || normalizedStatus === "FAILED"
    || normalizedStatus === "INVALID"
    || (parsedExitCode !== undefined && parsedExitCode !== 0)
  ) {
    status = "failed";
  } else {
    status = "completed";
  }

  const outputParts = [
    result.error ? `Error: ${result.error}` : undefined,
    strippedContent || undefined,
  ].filter((part): part is string => Boolean(part));
  const rawOutputText = outputParts.join("\n\n");
  const outputText = rawOutputText ? truncateToolOutput(rawOutputText) : "";

  if (status === "completed" && call.name === "write_file") {
    const filePath = readToolFilePath(call.args);
    const content = call.args?.Content;
    if (filePath && typeof content === "string" && call.args?.Append !== true) {
      return {
        ...base,
        sessionUpdate: "tool_call_update",
        status,
        content: [{ type: "diff", path: filePath, oldText: null, newText: content }],
      };
    }
  }

  if (status === "completed" && call.name === "edit_file") {
    const filePath = readToolFilePath(call.args);
    if (filePath) {
      const diffs = buildEditFileDiffItems(filePath, call.args, strippedContent);
      if (diffs.length > 0) {
        return {
          ...base,
          sessionUpdate: "tool_call_update",
          status,
          content: diffs,
        };
      }
    }
  }

  return {
    ...base,
    sessionUpdate: "tool_call_update",
    status,
    ...(parsedExitCode !== undefined ? { exitCode: parsedExitCode } : {}),
    ...(outputText
      ? {
          content: [{ type: "content", content: { type: "text", text: outputText } }],
          rawOutput: {
            output: outputText,
            ...(parsedExitCode !== undefined ? { exit_code: parsedExitCode } : {}),
          },
        }
      : parsedExitCode !== undefined
        ? { rawOutput: { exit_code: parsedExitCode } }
        : {}),
  };
}

function buildEditFileDiffItems(
  filePath: string,
  args: Record<string, unknown> | undefined,
  strippedResultContent: string,
): Record<string, unknown>[] {
  if (!args) return [];
  if (typeof args.Target === "string" && typeof args.Replacement === "string") {
    const startLineMatch = EDIT_START_LINE_PATTERN.exec(strippedResultContent);
    const parsedLine = startLineMatch ? Number.parseInt(startLineMatch[1]!, 10) : Number.NaN;
    const startLine = Number.isInteger(parsedLine) && parsedLine >= 1 ? parsedLine : undefined;
    return [{
      type: "diff",
      path: filePath,
      oldText: args.Target,
      newText: args.Replacement,
      ...(startLine !== undefined
        ? { _meta: { [ACP_DIFF_WINDOW_START_LINE_META_KEY]: startLine } }
        : {}),
    }];
  }
  if (Array.isArray(args.Edits)) {
    const diffs: Record<string, unknown>[] = [];
    for (const rawEdit of args.Edits) {
      const edit = asRecord(rawEdit);
      if (edit && typeof edit.Target === "string" && typeof edit.Replacement === "string") {
        diffs.push({
          type: "diff",
          path: filePath,
          oldText: edit.Target,
          newText: edit.Replacement,
        });
      }
    }
    return diffs;
  }
  return [];
}

function safeBrainMediaUrl(
  uri: string,
  canonicalConversationDir: string | undefined,
): string | undefined {
  if (!canonicalConversationDir) return undefined;
  let canonicalTarget: string;
  try {
    canonicalTarget = realpathSync(uri);
  } catch {
    return undefined;
  }
  if (!isInsideCanonicalRoot(canonicalTarget, canonicalConversationDir)) {
    return undefined;
  }
  return `pwragent-image://file/${encodeURIComponent(pathToFileURL(canonicalTarget).href)}`;
}

/**
 * Classifies PwrAgent's local `rollout.jsonl` records for an Antigravity
 * session into current-workspace prompt overlays, turn outcomes, terminal
 * snapshots, prior-workspace history, and synthetic overlays.
 */
export function analyzeAntigravityRolloutRecords(
  records: readonly AcpRolloutRecord[],
  workspaceAgentSessionId?: string,
): AntigravityRolloutOverlayState {
  const { current: currentRecords, previous: previousWorkspace } = acpWorkspaceHistory(
    [...records],
    workspaceAgentSessionId,
  );
  const replayPrompts: AcpReplayPromptIdentity[] = [];
  const localUpdates: AcpRolloutRecord[] = [];
  const turnOutcomes = new Map<string, AcpReplayTurnOutcome>();
  const terminalSnapshotsById = new Map<string, AntigravityTerminalSnapshot>();
  const syntheticRecords: AcpRolloutRecord[] = [];
  const steerDigests = new Set<string>();
  let hasProviderOnlyTurns = false;
  let hasMetadataOnlyPromptRecords = false;
  let hasTranscriptHistory = false;
  let hadAssistantOutput = false;

  for (const record of records) {
    if (isPwrAgentSyntheticAcpUpdate(record.update)) {
      syntheticRecords.push(record);
    }
  }

  for (const record of currentRecords) {
    if (isPwrAgentSyntheticAcpUpdate(record.update)) {
      continue;
    }
    if (isAcpClientTerminalSnapshot(record)) {
      const toolCallId = readAcpToolCallId(record.update);
      if (toolCallId) {
        terminalSnapshotsById.set(toolCallId, {
          toolCallId,
          receivedAt: record.receivedAt,
          update: record.update,
        });
      }
      continue;
    }
    const kind = readUpdateKind(record.update);
    if (usesAntigravityProviderHistory(record.update)) {
      hasProviderOnlyTurns = true;
    }
    if (record.update.pwragentHadAssistantOutput === true) {
      hasProviderOnlyTurns = true;
      hadAssistantOutput = true;
    }
    if (
      kind === "pwragent_user_prompt"
      || kind === "pwragent_steered_user_prompt"
      || kind === "pwragent_turn_failed"
      || kind === "turn_finished"
    ) {
      localUpdates.push(record);
      if (typeof record.update.turnId === "string" && (kind === "turn_finished" || kind === "pwragent_turn_failed")) {
        const status = kind === "pwragent_turn_failed"
          ? "failed"
          : record.update.stopReason === "cancelled"
            ? "interrupted"
            : "completed";
        turnOutcomes.set(record.update.turnId, {
          status,
          completedAt: readAcpUpdateTimestamp(record.update) ?? record.receivedAt,
        });
      }
    }
    if (kind === "pwragent_antigravity_prompt_identity" || kind === "pwragent_prompt_attachments") {
      hasMetadataOnlyPromptRecords = true;
    }
    if (
      kind === "agent_message_chunk"
      || kind === "agent_thought_chunk"
      || kind === "tool_call"
      || kind === "tool_call_update"
      || kind === "plan"
      || kind === "file"
      || kind === "terminal"
    ) {
      hasTranscriptHistory = true;
    }
    const identity = readAcpReplayPromptIdentity(record);
    if (identity) {
      replayPrompts.push(identity);
      if (identity.steerMessageId) {
        steerDigests.add(identity.textDigest);
      }
    }
  }

  return {
    currentRecords,
    previousWorkspace,
    replayPrompts,
    localUpdates,
    turnOutcomes,
    terminalSnapshots: [...terminalSnapshotsById.values()],
    syntheticRecords,
    hasProviderOnlyTurns,
    hasMetadataOnlyPromptRecords,
    hasTranscriptHistory,
    hadAssistantOutput,
    steerDigests,
  };
}

/**
 * True when an older pre-#4894 Antigravity rollout already contains full local
 * provider frames and has no post-#4894 stripped turns, so it can hydrate
 * directly from `rollout.jsonl` without touching `transcript_full.jsonl` or
 * spawning `agy acp`.
 */
export function isCompleteLegacyAntigravityRollout(
  overlay: AntigravityRolloutOverlayState,
): boolean {
  return !overlay.hasProviderOnlyTurns
    && !overlay.hasMetadataOnlyPromptRecords
    && overlay.hasTranscriptHistory;
}

function alignSliceStartPromptIndex(
  replayPrompts: readonly AcpReplayPromptIdentity[],
  sliceUsers: ReadonlyArray<{ textDigest: string; createdAt?: number }>,
): number {
  if (replayPrompts.length === 0 || sliceUsers.length === 0) {
    return 0;
  }
  const matchAtSlicePosition = (slicePos: number): number => {
    const target = sliceUsers[slicePos]!;
    let bestIndex = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < replayPrompts.length; index += 1) {
      const prompt = replayPrompts[index]!;
      if (prompt.steerMessageId || prompt.textDigest !== target.textDigest) {
        continue;
      }
      let score = 0;
      for (let lookahead = 1; lookahead < Math.min(4, sliceUsers.length - slicePos); lookahead += 1) {
        const nextPrompt = replayPrompts[index + lookahead];
        if (nextPrompt && nextPrompt.textDigest === sliceUsers[slicePos + lookahead]!.textDigest) {
          score += 1_000;
        } else {
          break;
        }
      }
      if (target.createdAt !== undefined) {
        const delta = Math.abs(prompt.receivedAt - target.createdAt);
        if (delta <= MAX_PROMPT_ALIGNMENT_TIME_DIFF_MS) {
          score += 500 - delta / 100;
        } else {
          score -= Math.min(400, delta / 10_000);
        }
      }
      if (score > bestScore) {
        bestScore = score;
        bestIndex = index;
      }
    }
    return bestIndex;
  };

  for (let slicePos = 0; slicePos < sliceUsers.length; slicePos += 1) {
    const matched = matchAtSlicePosition(slicePos);
    if (matched >= 0) {
      return matched;
    }
  }

  // No prompt digest in this slice matched `replayPrompts` (for example, turns
  // sent via `agy` CLI outside PwrAgent). Fall back to timestamp lower-bound
  // alignment rather than index 0 so earlier local turns never leak into this slice.
  const firstSliceCreatedAt = sliceUsers.find((user) => user.createdAt !== undefined)?.createdAt;
  if (firstSliceCreatedAt === undefined) {
    return replayPrompts.length;
  }
  const threshold = firstSliceCreatedAt - MAX_PROMPT_ALIGNMENT_TIME_DIFF_MS;
  for (let index = 0; index < replayPrompts.length; index += 1) {
    if (replayPrompts[index]!.receivedAt >= threshold) {
      return index;
    }
  }
  return replayPrompts.length;
}

function hasNonEmptyPreviousWorkspace(
  overlay: AntigravityRolloutOverlayState,
): overlay is AntigravityRolloutOverlayState & { previousWorkspace: AppServerThreadReplay } {
  return Boolean(overlay.previousWorkspace && overlay.previousWorkspace.entries.length > 0);
}

function mergePreviousWorkspaceWithSynthetics(params: {
  sessionId: string;
  cwd?: string;
  threadStatus: AppServerThreadStatus;
  previousWorkspace: AppServerThreadReplay;
  syntheticRecords: readonly AcpRolloutRecord[];
  nextPageFirstCreatedAt?: number;
}): AppServerThreadReplay {
  const {
    sessionId,
    cwd,
    threadStatus,
    previousWorkspace,
    syntheticRecords,
    nextPageFirstCreatedAt,
  } = params;
  let replay: AppServerThreadReplay = {
    ...previousWorkspace,
    threadStatus,
  };
  if (syntheticRecords.length > 0) {
    const synthetic = buildSyntheticReplay(sessionId, cwd, syntheticRecords);
    const windowed = filterSyntheticReplayForWindow({
      synthetic: synthetic.replay,
      positions: synthetic.positions,
      providerEntries: replay.entries,
      includesStartOfFile: true,
      includesEndOfFile: false,
      nextPageFirstCreatedAt,
    });
    if (windowed.replay.entries.length > 0 || windowed.replay.messages.length > 0) {
      replay = mergeAcpSyntheticHistory(replay, windowed.replay, windowed.positions);
    }
  }
  return inferAcpReplayTurns(replay);
}

function buildSyntheticReplay(
  sessionId: string,
  cwd: string | undefined,
  syntheticRecords: readonly AcpRolloutRecord[],
): { replay: AppServerThreadReplay; positions: Map<string, string | null> } {
  const normalizer = new AcpSessionReplayNormalizer(
    acpSessionReplayNormalizerOptions("acp:antigravity", cwd),
  );
  const positions = new Map<string, string | null>();
  for (const { update, receivedAt } of syntheticRecords) {
    if (!isPwrAgentSyntheticAcpUpdate(update)) continue;
    if (update.kind === ACP_SYNTHETIC_ARCHIVE_POSITIONS) {
      addAcpSyntheticArchivePositions(update, positions);
    } else {
      normalizer.apply({ sessionId, receivedAt, update });
    }
  }
  return { replay: normalizer.replay(), positions };
}

function filterSyntheticReplayForWindow(params: {
  synthetic: AppServerThreadReplay;
  positions: ReadonlyMap<string, string | null>;
  providerEntries: readonly AppServerThreadEntry[];
  includesStartOfFile: boolean;
  includesEndOfFile: boolean;
  nextPageFirstCreatedAt?: number;
}): { replay: AppServerThreadReplay; positions: Map<string, string | null> } {
  const {
    synthetic,
    positions,
    providerEntries,
    includesStartOfFile,
    includesEndOfFile,
    nextPageFirstCreatedAt,
  } = params;
  if (includesStartOfFile && includesEndOfFile) {
    return { replay: synthetic, positions: new Map(positions) };
  }
  const providerKeys = new Set(providerEntries.map((entry) => `${entry.type}:${entry.id}`));
  const minCreatedAt = providerEntries.find((entry) => typeof entry.createdAt === "number")?.createdAt;
  const filteredPositions = new Map<string, string | null>();
  const keptIds = new Set<string>();
  const filteredEntries = synthetic.entries.filter((entry) => {
    if (positions.has(entry.id)) {
      const anchor = positions.get(entry.id) ?? null;
      const keep = anchor === null ? includesStartOfFile : providerKeys.has(anchor);
      if (keep) {
        filteredPositions.set(entry.id, anchor);
        keptIds.add(entry.id);
      }
      return keep;
    }
    if (typeof entry.createdAt !== "number") {
      if (includesEndOfFile) {
        keptIds.add(entry.id);
        return true;
      }
      return false;
    }
    if (!includesStartOfFile && minCreatedAt !== undefined && entry.createdAt < minCreatedAt) {
      return false;
    }
    if (!includesEndOfFile && nextPageFirstCreatedAt !== undefined && entry.createdAt >= nextPageFirstCreatedAt) {
      return false;
    }
    keptIds.add(entry.id);
    return true;
  });
  return {
    replay: {
      ...synthetic,
      entries: filteredEntries,
      messages: synthetic.messages.filter((message) => keptIds.has(message.id)),
    },
    positions: filteredPositions,
  };
}

/**
 * Pure normalization pipeline: converts parsed `transcript_full.jsonl` steps
 * plus PwrAgent's local `rollout.jsonl` overlay into a normalized
 * `AppServerThreadReplay` matching live/replayed ACP transcripts.
 */
export function normalizeAntigravityBrainSteps(params: {
  sessionId: string;
  steps: readonly AntigravityBrainStep[];
  overlay: AntigravityRolloutOverlayState;
  cwd?: string;
  workspaceAgentSessionId?: string;
  threadStatus: AppServerThreadStatus;
  replayKit?: AcpReplayKit;
  canonicalConversationDir?: string;
  includesStartOfFile: boolean;
  includesEndOfFile: boolean;
  includePreviousWorkspace?: boolean;
  nextPageFirstCreatedAt?: number;
}): {
  replay: AppServerThreadReplay;
  entryOffsetById: Map<string, { byteOffset: number; createdAt?: number }>;
  matchedPromptCount: number;
  firstProviderCreatedAt?: number;
} {
  const {
    sessionId,
    steps,
    overlay,
    cwd,
    workspaceAgentSessionId,
    threadStatus,
    replayKit,
    canonicalConversationDir,
    includesStartOfFile,
    includesEndOfFile,
    includePreviousWorkspace = true,
    nextPageFirstCreatedAt,
  } = params;

  const normalizerOptions = {
    ...acpSessionReplayNormalizerOptions("acp:antigravity", cwd),
    ...(workspaceAgentSessionId ? { workspaceSessionId: workspaceAgentSessionId } : {}),
    ...(replayKit ? { replayKit } : {}),
  };
  const normalizer = new AcpSessionReplayNormalizer(normalizerOptions);

  // Align local rollout prompts to the first USER_INPUT in this slice.
  const sliceUsers: Array<{ textDigest: string; createdAt?: number }> = [];
  for (const step of steps) {
    if (step.type !== "USER_INPUT") continue;
    const { primaryText } = extractAntigravityUserInputParts(step.content ?? "");
    sliceUsers.push({
      textDigest: acpReplayPromptTextDigest(primaryText),
      createdAt: step.createdAt,
    });
  }
  const startPromptIndex = includesStartOfFile
    ? 0
    : alignSliceStartPromptIndex(overlay.replayPrompts, sliceUsers);
  const slicedPrompts = startPromptIndex > 0
    ? overlay.replayPrompts.slice(startPromptIndex)
    : overlay.replayPrompts;
  const usePromptOverlay = slicedPrompts.length > 0;
  if (usePromptOverlay) {
    normalizer.beginProviderPromptReplay(
      slicedPrompts,
      true,
      overlay.turnOutcomes,
    );
  }

  const entryOffsetById = new Map<string, { byteOffset: number; createdAt?: number }>();
  type PendingTool = {
    toolCallId: string;
    call: AntigravityBrainToolCall;
    createdAt: number;
  };
  let pendingTools: PendingTool[] = [];
  let lastAppliedAt = 0;
  const bufferedUserStepByteOffsets: number[] = [];

  const nextTimestamp = (candidate: number | undefined): number => {
    const value = candidate ?? (lastAppliedAt || Date.now());
    const clamped = value < lastAppliedAt ? lastAppliedAt : value;
    lastAppliedAt = clamped;
    return clamped;
  };

  const settlePendingTools = (at: number): void => {
    for (const pending of pendingTools) {
      normalizer.apply({
        sessionId,
        receivedAt: at,
        update: {
          ...buildToolCallBaseUpdate(pending.toolCallId, pending.call),
          sessionUpdate: "tool_call_update",
          status: "completed",
        },
      });
    }
    pendingTools = [];
  };

  for (const step of steps) {
    const anchor = step.stepIndex !== undefined ? String(step.stepIndex) : `off${step.byteOffset}`;

    if (step.type === "SYSTEM_MESSAGE" || step.type === "CHECKPOINT" || step.type === "ERROR_MESSAGE") {
      // Internal runtime envelopes, compaction summaries, and transient retry
      // errors are not replayed over ACP `session/load`. Do not clear
      // `pendingTools` because system messages can interleave with sibling
      // `GENERIC` results.
      continue;
    }

    if (step.type === "USER_INPUT") {
      if (pendingTools.length > 0) {
        settlePendingTools(lastAppliedAt || step.createdAt || Date.now());
      }
      const { primaryText, annotations } = extractAntigravityUserInputParts(step.content ?? "");
      const stepTime = nextTimestamp(step.createdAt);
      const userMessageId = `agy-brain-user:${anchor}`;
      const entriesBeforeCount = normalizer.replay().entries.length;
      let fedNormalizer = false;
      let recordedEntry = false;
      if (primaryText) {
        fedNormalizer = true;
        normalizer.apply({
          sessionId,
          receivedAt: stepTime,
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: userMessageId,
            content: { type: "text", text: primaryText },
          },
        });
      }
      for (const annotation of annotations) {
        fedNormalizer = true;
        normalizer.apply({
          sessionId,
          receivedAt: stepTime,
          update: {
            sessionUpdate: "user_message_chunk",
            messageId: userMessageId,
            content: { type: "text", text: annotation },
          },
        });
      }
      // If `bindProviderPrompt` bound to a local rollout prompt, sync
      // `lastAppliedAt` to that durable local timestamp so subsequent model
      // steps never clamp the local prompt timestamp backward.
      const latestEntries = normalizer.replay().entries;
      const latestEntry = latestEntries.length > entriesBeforeCount
        ? latestEntries[latestEntries.length - 1]
        : undefined;
      if (latestEntry?.type === "message" && latestEntry.role === "user") {
        if (typeof latestEntry.createdAt === "number" && latestEntry.createdAt > lastAppliedAt) {
          lastAppliedAt = latestEntry.createdAt;
        }
        entryOffsetById.set(latestEntry.id, {
          byteOffset: step.byteOffset,
          createdAt: latestEntry.createdAt,
        });
        recordedEntry = true;
      }
      // Attach `.user_uploaded/` media only when the user message does not
      // already carry retained attachment image parts from `rollout.jsonl`.
      if (step.media?.length) {
        const currentLatest = normalizer.replay().entries.at(-1);
        const alreadyHasImages =
          currentLatest?.type === "message"
          && currentLatest.role === "user"
          && Boolean(currentLatest.parts?.some((part) => part.type === "image"));
        if (!alreadyHasImages) {
          for (const item of step.media) {
            const url = safeBrainMediaUrl(item.uri, canonicalConversationDir);
            if (!url) continue;
            fedNormalizer = true;
            normalizer.apply({
              sessionId,
              receivedAt: lastAppliedAt || stepTime,
              update: {
                sessionUpdate: "user_message_chunk",
                messageId: userMessageId,
                content: {
                  type: "image",
                  mimeType: item.mimeType ?? "image/png",
                  uri: url,
                },
              },
            });
          }
          const updatedLatest = normalizer.replay().entries.at(-1);
          if (
            updatedLatest?.type === "message"
            && updatedLatest.role === "user"
            && !entryOffsetById.has(updatedLatest.id)
          ) {
            entryOffsetById.set(updatedLatest.id, {
              byteOffset: step.byteOffset,
              createdAt: updatedLatest.createdAt,
            });
            recordedEntry = true;
          }
        }
      }
      if (fedNormalizer && !recordedEntry) {
        bufferedUserStepByteOffsets.push(step.byteOffset);
      }
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      if (pendingTools.length > 0) {
        settlePendingTools(lastAppliedAt || step.createdAt || Date.now());
      }
      const stepTime = nextTimestamp(step.createdAt);
      const messageId = `agy-brain:${anchor}`;
      if (step.thinking && step.thinking.trim()) {
        normalizer.apply({
          sessionId,
          receivedAt: stepTime,
          update: {
            sessionUpdate: "agent_thought_chunk",
            messageId,
            content: { type: "text", text: step.thinking },
          },
        });
      }
      if (step.content && step.content.trim()) {
        normalizer.apply({
          sessionId,
          receivedAt: stepTime,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId,
            content: { type: "text", text: step.content },
          },
        });
      }
      if (step.toolCalls?.length) {
        for (const [callIndex, call] of step.toolCalls.entries()) {
          const toolCallId = `agy-brain-tool:${anchor}:${callIndex}`;
          pendingTools.push({ toolCallId, call, createdAt: stepTime });
          normalizer.apply({
            sessionId,
            receivedAt: stepTime,
            update: {
              ...buildToolCallBaseUpdate(toolCallId, call),
              sessionUpdate: "tool_call",
              status: "in_progress",
            },
          });
        }
      }
      continue;
    }

    if (step.type === "GENERIC" && pendingTools.length > 0) {
      const pending = pendingTools.shift()!;
      const stepTime = nextTimestamp(step.createdAt ?? pending.createdAt);
      normalizer.apply({
        sessionId,
        receivedAt: stepTime,
        update: buildToolCompletionUpdate({
          toolCallId: pending.toolCallId,
          call: pending.call,
          result: step,
        }),
      });
    }
  }

  if (threadStatus !== "active" && pendingTools.length > 0) {
    settlePendingTools(lastAppliedAt || Date.now());
  }

  if (usePromptOverlay) {
    normalizer.endProviderPromptReplay(lastAppliedAt || undefined);
  }

  // Backfill byte offsets for any user messages that were buffered in
  // `pendingText` until `endProviderPromptReplay` flushed them. Only steps
  // that actually fed content without immediately emitting an entry are queued
  // in `bufferedUserStepByteOffsets`, so skipped/empty USER_INPUT steps never
  // break backfill for buffered entries.
  const unmappedUserEntries = normalizer.replay().entries.filter(
    (entry) => entry.type === "message" && entry.role === "user" && !entryOffsetById.has(entry.id),
  );
  const backfillCount = Math.min(unmappedUserEntries.length, bufferedUserStepByteOffsets.length);
  for (let index = 0; index < backfillCount; index += 1) {
    const entry = unmappedUserEntries[index]!;
    entryOffsetById.set(entry.id, {
      byteOffset: bufferedUserStepByteOffsets[index]!,
      createdAt: entry.createdAt,
    });
  }

  // Merge local rollout history (failed turns, local-only prompts, turn outcomes)
  // scoped to this slice's time/prompt window so earlier failed turns stay on
  // earlier pages.
  const firstSliceUserCreatedAt = sliceUsers.find((user) => user.createdAt !== undefined)?.createdAt;
  const sliceMinPromptAt = !includesStartOfFile
    ? (startPromptIndex < overlay.replayPrompts.length
      ? overlay.replayPrompts[startPromptIndex]!.receivedAt
      : firstSliceUserCreatedAt)
    : undefined;
  const localUpdatesForSlice = overlay.localUpdates.filter((record) => {
    if (!includesStartOfFile && sliceMinPromptAt !== undefined && record.receivedAt < sliceMinPromptAt) {
      return false;
    }
    if (!includesEndOfFile && nextPageFirstCreatedAt !== undefined && record.receivedAt >= nextPageFirstCreatedAt) {
      return false;
    }
    return true;
  });

  if (localUpdatesForSlice.length > 0 && (overlay.hasProviderOnlyTurns || overlay.turnOutcomes.size > 0)) {
    const localNormalizer = new AcpSessionReplayNormalizer(normalizerOptions);
    for (const record of localUpdatesForSlice) {
      localNormalizer.apply({
        sessionId,
        receivedAt: record.receivedAt,
        update: record.update,
      });
    }
    normalizer.mergeLocalAntigravityHistory(localNormalizer.replay(), overlay.turnOutcomes);
  }

  // Overlay any client-owned terminal snapshots belonging to this slice.
  // Because `transcript_full.jsonl` synthesizes `agy-brain-tool:*` IDs rather
  // than ACP runtime `toolCallId`s, try direct ID lookup first and then match
  // remaining snapshots against unmatched brain-hydrated command activities by
  // command text and closest timestamp.
  if (overlay.terminalSnapshots.length > 0) {
    const matchedActivityIds = new Set<string>();
    const currentEntries = normalizer.replay().entries;
    const directActivityIds = new Set(
      currentEntries
        .filter((entry) => entry.type === "activity")
        .map((entry) => entry.id),
    );
    for (const snapshot of overlay.terminalSnapshots) {
      if (!includesStartOfFile && sliceMinPromptAt !== undefined && snapshot.receivedAt < sliceMinPromptAt) {
        continue;
      }
      if (!includesEndOfFile && nextPageFirstCreatedAt !== undefined && snapshot.receivedAt >= nextPageFirstCreatedAt) {
        continue;
      }
      if (directActivityIds.has(snapshot.toolCallId)) {
        normalizer.overlayClientTerminalSnapshot(snapshot.toolCallId, snapshot.update);
        matchedActivityIds.add(snapshot.toolCallId);
        continue;
      }
      const snapshotCommand = readTrimmedString(snapshot.update.command);
      if (!snapshotCommand) continue;
      let bestMatchId: string | undefined;
      let bestDelta = Number.POSITIVE_INFINITY;
      for (const entry of currentEntries) {
        if (entry.type !== "activity" || matchedActivityIds.has(entry.id)) continue;
        const detail = entry.details[0];
        if (detail?.kind !== "command") continue;
        const candidateCommand = readTrimmedString(
          detail.command?.rawCommand ?? detail.command?.displayCommand,
        );
        if (candidateCommand !== snapshotCommand) continue;
        const delta = typeof entry.createdAt === "number"
          ? Math.abs(entry.createdAt - snapshot.receivedAt)
          : 0;
        if (delta < bestDelta) {
          bestDelta = delta;
          bestMatchId = entry.id;
        }
      }
      if (bestMatchId) {
        normalizer.overlayClientTerminalSnapshot(bestMatchId, snapshot.update);
        matchedActivityIds.add(bestMatchId);
      }
    }
  }

  let replay: AppServerThreadReplay = {
    ...normalizer.replay(),
    threadStatus,
  };
  const firstProviderCreatedAt = replay.entries.find(
    (entry) => typeof entry.createdAt === "number",
  )?.createdAt;

  const hasPrevious = hasNonEmptyPreviousWorkspace(overlay);

  // Prepend prior workspace history when this slice reaches byte 0 and the
  // caller did not defer prior-workspace paging to the `endOffset === 0` page.
  if (includesStartOfFile && includePreviousWorkspace && hasPrevious) {
    replay = prependAcpWorkspaceHistory(overlay.previousWorkspace, replay);
  }

  // Merge synthetic overlays (Job Monitor completions, reviews, archive positions)
  // belonging to this window. When `previousWorkspace` is deferred to the
  // `endOffset === 0` page, keep pre-handoff timed/anchored synthetics for that
  // prior-workspace page so bounded pagination preserves chronological parity.
  if (overlay.syntheticRecords.length > 0) {
    const synthetic = buildSyntheticReplay(sessionId, cwd, overlay.syntheticRecords);
    const windowed = filterSyntheticReplayForWindow({
      synthetic: synthetic.replay,
      positions: synthetic.positions,
      providerEntries: replay.entries,
      includesStartOfFile: includesStartOfFile && (includePreviousWorkspace || !hasPrevious),
      includesEndOfFile,
      nextPageFirstCreatedAt,
    });
    if (windowed.replay.entries.length > 0 || windowed.replay.messages.length > 0) {
      replay = mergeAcpSyntheticHistory(replay, windowed.replay, windowed.positions);
    }
  }

  replay = inferAcpReplayTurns(replay);

  // Also map user entries that were flushed from `pendingText` during
  // `endProviderPromptReplay` or bound via `mergeLocalAntigravityHistory`.
  let matchedPromptCount = 0;
  for (const entry of replay.entries) {
    if (entry.type === "message" && entry.role === "user" && entry.id.startsWith("user:")) {
      matchedPromptCount += 1;
    }
  }

  return {
    replay,
    entryOffsetById,
    matchedPromptCount,
    ...(firstProviderCreatedAt !== undefined ? { firstProviderCreatedAt } : {}),
  };
}

/**
 * Scans `transcript_full.jsonl` backwards from `endOffset` in bounded async
 * chunks until at least `targetRootTurns` root `USER_INPUT` turns (plus one
 * preceding turn to establish `hasEarlierBytes`) are found or byte 0 is reached.
 */
async function scanBrainUserBoundariesBackward(params: {
  handle: FileHandle;
  endOffset: number;
  targetRootTurns: number;
  steerDigests: ReadonlySet<string>;
  signal?: AbortSignal;
}): Promise<{
  sliceStartOffset: number;
  hasEarlierBytes: boolean;
  boundaries: UserBoundaryRecord[];
  bytesScanned: number;
}> {
  const { handle, endOffset, targetRootTurns, steerDigests, signal } = params;
  if (targetRootTurns <= 0) {
    return {
      sliceStartOffset: endOffset,
      hasEarlierBytes: endOffset > 0,
      boundaries: [],
      bytesScanned: 0,
    };
  }
  const boundariesDesc: UserBoundaryRecord[] = [];
  let rootTurnsFound = 0;
  let cursor = endOffset;
  let bytesScanned = 0;
  // Chunks of an incomplete line extending rightwards toward later bytes, stored
  // in reverse order (later chunks first) so multi-chunk lines stay strictly O(N).
  let pendingTailChunks: Buffer[] = [];
  let pendingTailBytes = 0;
  const readBuffer = Buffer.allocUnsafe(ANTIGRAVITY_BRAIN_READ_CHUNK_BYTES);

  const inspectLine = (lineBuffer: Buffer, lineStartOffset: number): boolean => {
    if (lineBuffer.length === 0) return false;
    // Fast pre-filter before UTF-8 decode and JSON.parse: only lines containing
    // `USER_INPUT` (or a Unicode escape) can be user turn boundaries.
    if (
      !lineBuffer.includes("USER_INPUT")
      && !lineBuffer.includes("\\u")
    ) {
      return false;
    }
    const text = lineBuffer.toString("utf8");
    const parsed = parseAntigravityBrainStepLine(text, lineStartOffset);
    if (!parsed.recognized || parsed.step.type !== "USER_INPUT") {
      return false;
    }
    const { primaryText } = extractAntigravityUserInputParts(parsed.step.content ?? "");
    const textDigest = acpReplayPromptTextDigest(primaryText);
    const isSteerCandidate = steerDigests.has(textDigest);
    boundariesDesc.push({
      byteOffset: lineStartOffset,
      stepIndex: parsed.step.stepIndex,
      createdAt: parsed.step.createdAt,
      textDigest,
      isSteerCandidate,
    });
    if (!isSteerCandidate) {
      rootTurnsFound += 1;
    }
    return rootTurnsFound > targetRootTurns;
  };

  let stopScanning = false;
  while (cursor > 0 && !stopScanning) {
    signal?.throwIfAborted();
    const readSize = Math.min(ANTIGRAVITY_BRAIN_READ_CHUNK_BYTES, cursor);
    const readOffset = cursor - readSize;
    const { bytesRead } = await handle.read(readBuffer, 0, readSize, readOffset);
    signal?.throwIfAborted();
    if (bytesRead === 0) break;
    bytesScanned += bytesRead;
    const chunk = Buffer.from(readBuffer.subarray(0, bytesRead));

    let lineEnd = chunk.length;
    let firstNlInChunk = -1;
    while (lineEnd > 0) {
      const nl = chunk.lastIndexOf(0x0a, lineEnd - 1);
      if (nl < 0) {
        break;
      }
      firstNlInChunk = nl;
      const lineStart = nl + 1;
      if (pendingTailChunks.length > 0) {
        const prefix = chunk.subarray(lineStart, lineEnd);
        const parts: Buffer[] = [];
        if (prefix.length > 0) parts.push(prefix);
        for (let index = pendingTailChunks.length - 1; index >= 0; index -= 1) {
          parts.push(pendingTailChunks[index]!);
        }
        const fullLine = parts.length === 1
          ? parts[0]!
          : Buffer.concat(parts, prefix.length + pendingTailBytes);
        pendingTailChunks = [];
        pendingTailBytes = 0;
        if (inspectLine(fullLine, readOffset + lineStart)) {
          stopScanning = true;
          break;
        }
      } else if (lineStart < lineEnd) {
        if (inspectLine(chunk.subarray(lineStart, lineEnd), readOffset + lineStart)) {
          stopScanning = true;
          break;
        }
      }
      lineEnd = nl;
    }
    if (!stopScanning) {
      const leading = firstNlInChunk >= 0 ? chunk.subarray(0, firstNlInChunk) : chunk;
      if (leading.length > 0) {
        pendingTailChunks.push(leading);
        pendingTailBytes += leading.length;
      }
    }
    cursor = readOffset;
  }

  if (!stopScanning && pendingTailChunks.length > 0) {
    const parts: Buffer[] = [];
    for (let index = pendingTailChunks.length - 1; index >= 0; index -= 1) {
      parts.push(pendingTailChunks[index]!);
    }
    const fullLine = parts.length === 1
      ? parts[0]!
      : Buffer.concat(parts, pendingTailBytes);
    inspectLine(fullLine, 0);
  }

  const boundaries = boundariesDesc.reverse();
  if (rootTurnsFound <= targetRootTurns) {
    return {
      sliceStartOffset: 0,
      hasEarlierBytes: false,
      boundaries,
      bytesScanned,
    };
  }

  // Keep the latest `targetRootTurns` non-steer turns (plus any interleaved steers
  // after the oldest retained root turn).
  let keptRootTurns = 0;
  let startBoundaryIndex = 0;
  for (let index = boundaries.length - 1; index >= 0; index -= 1) {
    if (!boundaries[index]!.isSteerCandidate) {
      keptRootTurns += 1;
      if (keptRootTurns === targetRootTurns) {
        startBoundaryIndex = index;
        break;
      }
    }
  }
  const sliceStartOffset = boundaries[startBoundaryIndex]?.byteOffset ?? 0;
  return {
    sliceStartOffset,
    hasEarlierBytes: sliceStartOffset > 0,
    boundaries: boundaries.slice(startBoundaryIndex),
    bytesScanned,
  };
}

/**
 * Streams `[startOffset, endOffset)` forward in bounded async chunks, yielding
 * to the event loop between reads so large transcripts never block the main thread.
 */
async function readBrainStepsRange(params: {
  handle: FileHandle;
  startOffset: number;
  endOffset: number;
  signal?: AbortSignal;
}): Promise<{
  steps: AntigravityBrainStep[];
  recognizedSteps: number;
  unrecognizedLines: number;
  bytesRead: number;
}> {
  const { handle, startOffset, endOffset, signal } = params;
  const steps: AntigravityBrainStep[] = [];
  let recognizedSteps = 0;
  let unrecognizedLines = 0;
  let bytesReadTotal = 0;
  const buffer = Buffer.allocUnsafe(ANTIGRAVITY_BRAIN_READ_CHUNK_BYTES);
  let position = startOffset;
  let currentLineOffset = startOffset;
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;

  const pushLineBuffer = (lineBuffer: Buffer, lineOffset: number): void => {
    const trimmed = lineBuffer.toString("utf8").trim();
    if (trimmed) {
      const parsed = parseAntigravityBrainStepLine(trimmed, lineOffset);
      if (parsed.recognized) {
        steps.push(parsed.step);
        recognizedSteps += 1;
      } else {
        unrecognizedLines += 1;
      }
    }
  };

  while (position < endOffset) {
    signal?.throwIfAborted();
    const toRead = Math.min(buffer.length, endOffset - position);
    const { bytesRead } = await handle.read(buffer, 0, toRead, position);
    signal?.throwIfAborted();
    if (bytesRead === 0) break;
    const chunkStartOffset = position;
    position += bytesRead;
    bytesReadTotal += bytesRead;
    const chunk = Buffer.from(buffer.subarray(0, bytesRead));

    let sliceStart = 0;
    let nl = chunk.indexOf(0x0a, sliceStart);
    while (nl !== -1) {
      const segment = chunk.subarray(sliceStart, nl);
      if (pendingChunks.length > 0) {
        if (segment.length > 0) pendingChunks.push(segment);
        const fullLine = pendingChunks.length === 1
          ? pendingChunks[0]!
          : Buffer.concat(pendingChunks, pendingBytes + segment.length);
        pushLineBuffer(fullLine, currentLineOffset);
        pendingChunks = [];
        pendingBytes = 0;
      } else if (segment.length > 0) {
        pushLineBuffer(segment, currentLineOffset);
      }
      sliceStart = nl + 1;
      currentLineOffset = chunkStartOffset + sliceStart;
      nl = chunk.indexOf(0x0a, sliceStart);
    }
    if (sliceStart < chunk.length) {
      const trailing = chunk.subarray(sliceStart);
      pendingChunks.push(trailing);
      pendingBytes += trailing.length;
    }
  }
  if (pendingChunks.length > 0) {
    const fullLine = pendingChunks.length === 1
      ? pendingChunks[0]!
      : Buffer.concat(pendingChunks, pendingBytes);
    pushLineBuffer(fullLine, currentLineOffset);
  }
  return { steps, recognizedSteps, unrecognizedLines, bytesRead: bytesReadTotal };
}

function passesBrainCompletenessCheck(params: {
  recognizedSteps: number;
  replay: AppServerThreadReplay;
  overlay: AntigravityRolloutOverlayState;
  includesStartOfFile: boolean;
  includesEndOfFile: boolean;
}): boolean {
  const { recognizedSteps, replay, overlay, includesStartOfFile, includesEndOfFile } = params;
  if (recognizedSteps === 0) {
    return false;
  }
  // If PwrAgent recorded that a turn produced assistant output, verify the
  // full brain transcript actually contains at least one assistant message so
  // a stale or misdirected brain file falls back cleanly to `session/load`.
  if (includesStartOfFile && includesEndOfFile && overlay.hadAssistantOutput) {
    const hasAssistant = replay.entries.some(
      (entry) => entry.type === "message" && entry.role === "assistant",
    );
    if (!hasAssistant) {
      return false;
    }
  }
  return true;
}

function isAntigravityProviderCursorEntry(entry: AppServerThreadEntry): boolean {
  return !isOverlayOwnedTranscriptEntry(entry, "acp:antigravity");
}

function formatBrainTailPageToken(
  ino: bigint,
  endOffset: number,
  nextPageFirstCreatedAt?: number,
): string {
  const createdAtPart =
    nextPageFirstCreatedAt !== undefined && Number.isSafeInteger(nextPageFirstCreatedAt)
      ? String(nextPageFirstCreatedAt)
      : "-";
  return `${BRAIN_TAIL_PAGE_PREFIX}${ino}:${endOffset}:${createdAtPart}`;
}

function parseBrainTailPageToken(
  token: string | undefined,
): { ino: bigint; endOffset: number; nextPageFirstCreatedAt?: number } | undefined {
  if (!token?.startsWith(BRAIN_TAIL_PAGE_PREFIX)) return undefined;
  const parts = token.slice(BRAIN_TAIL_PAGE_PREFIX.length).split(":");
  if (parts.length !== 3) return undefined;
  try {
    const ino = BigInt(parts[0]!);
    const endOffset = Number.parseInt(parts[1]!, 10);
    if (!Number.isSafeInteger(endOffset) || endOffset < 0) return undefined;
    const rawCreatedAt = parts[2]!;
    if (rawCreatedAt === "-") {
      return { ino, endOffset };
    }
    const nextPageFirstCreatedAt = Number.parseInt(rawCreatedAt, 10);
    if (!Number.isSafeInteger(nextPageFirstCreatedAt)) return undefined;
    return { ino, endOffset, nextPageFirstCreatedAt };
  } catch {
    return undefined;
  }
}

function brainTailEntryBoundary(entry: AppServerThreadEntry): string {
  return tailDigest(JSON.stringify([entry.id, entry.turn?.id ?? entry.id, entry.turn?.rootTurnId]));
}

export class AntigravityBrainTranscriptReader {
  private readonly sessionCache = new Map<string, CachedBrainSession>();
  private readonly inFlightPages = new Map<string, InFlightBrainPage>();

  async readPage(params: {
    sessionId: string;
    protocolSessionId: string;
    rolloutRecords: readonly AcpRolloutRecord[];
    overlayCut: string;
    cwd?: string;
    workspaceAgentSessionId?: string;
    threadStatus: AppServerThreadStatus;
    launchDescriptor?: Pick<AcpLaunchDescriptor, "args" | "env">;
    homeDir?: string;
    replayKit?: AcpReplayKit;
    limit?: number;
    before?: string;
    signal?: AbortSignal;
  }): Promise<AntigravityBrainPageResult | undefined> {
    const {
      sessionId,
      protocolSessionId,
      rolloutRecords,
      overlayCut,
      cwd,
      workspaceAgentSessionId,
      threadStatus,
      launchDescriptor,
      homeDir,
      replayKit,
      limit,
      before,
      signal,
    } = params;
    signal?.throwIfAborted();

    const resolvedHomeDir = resolveDefaultAntigravityBrainHomeDir({
      launchDescriptor,
      homeDir,
    });
    if (!resolvedHomeDir) {
      return undefined;
    }

    const opened = await this.openBrainTranscript(resolvedHomeDir, protocolSessionId);
    if (!opened) {
      return undefined;
    }
    const { handle, stat, transcriptPath, canonicalConversationDir } = opened;
    const fileSizeBytes = Number(stat.size);

    const normalizedLimit =
      limit === undefined ? undefined : Math.max(0, Math.floor(limit));
    const pageKey = JSON.stringify([normalizedLimit ?? null, before ?? null, threadStatus]);
    const flightKey = `${transcriptPath}|${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}|${overlayCut}|${cwd ?? ""}|${workspaceAgentSessionId ?? ""}|${pageKey}`;

    const cachedSession = this.getValidCachedSession({
      transcriptPath,
      stat,
      overlayCut,
      cwd,
      workspaceAgentSessionId,
    });
    const cachedPage = cachedSession?.pages.get(pageKey);
    if (cachedPage) {
      await handle.close();
      return {
        replay: cachedPage.replay,
        ...(cachedPage.followingTurn ? { followingTurn: cachedPage.followingTurn } : {}),
        stats: {
          fileSizeBytes: cachedPage.fileSizeBytes,
          bytesRead: 0,
          stepsParsed: 0,
          cacheHit: true,
          sliced: cachedPage.sliced,
        },
      };
    }

    const candidateFlight = this.inFlightPages.get(flightKey);
    let flight = candidateFlight && !candidateFlight.controller.signal.aborted
      ? candidateFlight
      : undefined;
    if (flight) {
      await handle.close();
    } else {
      const controller = new AbortController();
      const flightSignal = controller.signal;
      const promise = (async (): Promise<AntigravityBrainPageResult | undefined> => {
        try {
          const sessionCacheEntry = this.ensureCachedSession({
            transcriptPath,
            stat,
            overlayCut,
            cwd,
            workspaceAgentSessionId,
          });
          const overlay = analyzeAntigravityRolloutRecords(rolloutRecords, workspaceAgentSessionId);
          const hasPrevious = hasNonEmptyPreviousWorkspace(overlay);

          // Fast bounded reverse-scan path: initial open (`limit` set, no `before`)
          // OR scroll-back (`before` matches a previously recorded turn byte offset).
          const beforeAnchor = before !== undefined
            ? sessionCacheEntry.cursorToOffset.get(before)
            : undefined;

          if (normalizedLimit === 0 && (before === undefined || beforeAnchor !== undefined)) {
            const emptyReplay: AppServerThreadReplay = {
              entries: [],
              messages: [],
              pagination: { supportsPagination: true, hasPreviousPage: false },
              threadStatus,
            };
            return {
              replay: emptyReplay,
              ...(beforeAnchor?.nextTurn ? { followingTurn: beforeAnchor.nextTurn } : {}),
              stats: {
                fileSizeBytes,
                bytesRead: 0,
                stepsParsed: 0,
                cacheHit: false,
                sliced: true,
              },
            };
          }

          const canUseBoundedSlice =
            normalizedLimit !== undefined
            && (before === undefined || beforeAnchor !== undefined);

          if (canUseBoundedSlice) {
            const endOffset = beforeAnchor ? beforeAnchor.byteOffset : fileSizeBytes;
            if (endOffset === 0) {
              // Reached the start of the current brain transcript; if a prior
              // workspace handoff snapshot exists, merge its synthetic window
              // and page from it.
              if (hasPrevious) {
                const previousMerged = mergePreviousWorkspaceWithSynthetics({
                  sessionId,
                  cwd,
                  threadStatus,
                  previousWorkspace: overlay.previousWorkspace,
                  syntheticRecords: overlay.syntheticRecords,
                  nextPageFirstCreatedAt: beforeAnchor?.firstCreatedAt,
                });
                const previousPaged = pageThreadReplay(
                  previousMerged,
                  { limit: normalizedLimit },
                  { isCursorEntry: isAntigravityProviderCursorEntry },
                );
                const result: AntigravityBrainPageResult = {
                  replay: previousPaged,
                  ...(beforeAnchor?.nextTurn ? { followingTurn: beforeAnchor.nextTurn } : {}),
                  stats: {
                    fileSizeBytes,
                    bytesRead: 0,
                    stepsParsed: 0,
                    cacheHit: false,
                    sliced: true,
                  },
                };
                this.storeCachedPage(sessionCacheEntry, pageKey, result);
                return result;
              }
              const emptyReplay: AppServerThreadReplay = {
                entries: [],
                messages: [],
                pagination: { supportsPagination: true, hasPreviousPage: false },
                threadStatus,
              };
              return {
                replay: emptyReplay,
                ...(beforeAnchor?.nextTurn ? { followingTurn: beforeAnchor.nextTurn } : {}),
                stats: {
                  fileSizeBytes,
                  bytesRead: 0,
                  stepsParsed: 0,
                  cacheHit: false,
                  sliced: true,
                },
              };
            }

            const scan = await scanBrainUserBoundariesBackward({
              handle,
              endOffset,
              targetRootTurns: normalizedLimit,
              steerDigests: overlay.steerDigests,
              signal: flightSignal,
            });
            const read = await readBrainStepsRange({
              handle,
              startOffset: scan.sliceStartOffset,
              endOffset,
              signal: flightSignal,
            });
            const includesStartOfFile = scan.sliceStartOffset === 0;
            const includesEndOfFile = endOffset === fileSizeBytes;
            const normalized = normalizeAntigravityBrainSteps({
              sessionId,
              steps: read.steps,
              overlay,
              cwd,
              workspaceAgentSessionId,
              threadStatus,
              replayKit,
              canonicalConversationDir,
              includesStartOfFile,
              includesEndOfFile,
              // Defer prior-workspace history to the `endOffset === 0` page so
              // bounded slices stay an exact disjoint partition of the transcript.
              includePreviousWorkspace: false,
              nextPageFirstCreatedAt: beforeAnchor?.firstCreatedAt,
            });

            if (!passesBrainCompletenessCheck({
              recognizedSteps: read.recognizedSteps,
              replay: normalized.replay,
              overlay,
              includesStartOfFile,
              includesEndOfFile,
            })) {
              return undefined;
            }

            // The backward scan already bounded this slice to at most
            // `normalizedLimit` root turns starting at `scan.sliceStartOffset`.
            // Do not run entry-count `pageThreadReplay` over it (turnless
            // synthetic overlays would cause entry-count truncation and drop
            // earlier entries in the slice when the cursor maps to
            // `scan.sliceStartOffset`).
            const hasEarlier =
              scan.hasEarlierBytes
              || (includesStartOfFile && hasPrevious);
            const pagination = mintEntryCursorPagination(
              normalized.replay.entries,
              hasEarlier,
              isAntigravityProviderCursorEntry,
            );
            const pagedReplay: AppServerThreadReplay = {
              ...normalized.replay,
              pagination,
            };

            // Record exact byte offsets for every user boundary in this slice,
            // including the minted `previousCursor`, so scroll-back stays O(page).
            const turnByEntryId = new Map<string, AppServerThreadTurnMetadata | undefined>();
            for (const entry of pagedReplay.entries) {
              if (normalized.entryOffsetById.has(entry.id) || entry.id === pagination.previousCursor) {
                turnByEntryId.set(entry.id, entry.turn);
              }
            }
            for (const [entryId, anchor] of normalized.entryOffsetById) {
              sessionCacheEntry.cursorToOffset.set(entryId, {
                byteOffset: anchor.byteOffset,
                firstCreatedAt: anchor.createdAt,
                nextTurn: turnByEntryId.get(entryId),
              });
            }
            if (pagination.previousCursor) {
              // Pin the page's exact lower bound (`scan.sliceStartOffset` and
              // `firstProviderCreatedAt`) so the next page's upper bound forms a
              // provably disjoint partition for both brain bytes and synthetics.
              sessionCacheEntry.cursorToOffset.set(pagination.previousCursor, {
                byteOffset: scan.sliceStartOffset,
                firstCreatedAt: normalized.firstProviderCreatedAt,
                nextTurn: turnByEntryId.get(pagination.previousCursor),
              });
            }

            const result: AntigravityBrainPageResult = {
              replay: pagedReplay,
              ...(beforeAnchor?.nextTurn ? { followingTurn: beforeAnchor.nextTurn } : {}),
              stats: {
                fileSizeBytes,
                bytesRead: scan.bytesScanned + read.bytesRead,
                stepsParsed: read.recognizedSteps,
                cacheHit: false,
                sliced: !includesStartOfFile || !includesEndOfFile,
              },
            };
            this.storeCachedPage(sessionCacheEntry, pageKey, result);
            return result;
          }

          // Full read or uncached/arbitrary `before` cursor: stream the whole file
          // asynchronously in bounded chunks and apply standard paging.
          let fullReplay =
            sessionCacheEntry.fullReplay?.threadStatus === threadStatus
              ? sessionCacheEntry.fullReplay
              : undefined;
          let bytesRead = 0;
          let stepsParsed = 0;
          if (!fullReplay) {
            const read = await readBrainStepsRange({
              handle,
              startOffset: 0,
              endOffset: fileSizeBytes,
              signal: flightSignal,
            });
            bytesRead = read.bytesRead;
            stepsParsed = read.recognizedSteps;
            const normalized = normalizeAntigravityBrainSteps({
              sessionId,
              steps: read.steps,
              overlay,
              cwd,
              workspaceAgentSessionId,
              threadStatus,
              replayKit,
              canonicalConversationDir,
              includesStartOfFile: true,
              includesEndOfFile: true,
            });
            if (!passesBrainCompletenessCheck({
              recognizedSteps: read.recognizedSteps,
              replay: normalized.replay,
              overlay,
              includesStartOfFile: true,
              includesEndOfFile: true,
            })) {
              return undefined;
            }
            fullReplay = normalized.replay;
            const turnByEntryId = new Map<string, AppServerThreadTurnMetadata | undefined>();
            for (const entry of fullReplay.entries) {
              if (normalized.entryOffsetById.has(entry.id)) {
                turnByEntryId.set(entry.id, entry.turn);
              }
            }
            for (const [entryId, anchor] of normalized.entryOffsetById) {
              sessionCacheEntry.cursorToOffset.set(entryId, {
                byteOffset: anchor.byteOffset,
                firstCreatedAt: anchor.createdAt,
                nextTurn: turnByEntryId.get(entryId),
              });
            }
            if (stat.size <= MAX_CACHED_FULL_REPLAY_BYTES) {
              sessionCacheEntry.fullReplay = fullReplay;
            }
          }

          const followingTurn = before !== undefined
            ? nextThreadReplayTurn(fullReplay, before)
            : undefined;
          const replay = normalizedLimit !== undefined || before !== undefined
            ? pageThreadReplay(
                fullReplay,
                { limit: normalizedLimit, before },
                { isCursorEntry: isAntigravityProviderCursorEntry },
              )
            : fullReplay;

          const result: AntigravityBrainPageResult = {
            replay,
            ...(followingTurn ? { followingTurn } : {}),
            stats: {
              fileSizeBytes,
              bytesRead,
              stepsParsed,
              cacheHit: bytesRead === 0,
              sliced: false,
            },
          };
          this.storeCachedPage(sessionCacheEntry, pageKey, result);
          return result;
        } finally {
          await handle.close();
        }
      })();
      // Prevent unhandled rejection when all callers detach before the flight settles.
      const createdFlight: InFlightBrainPage = { controller, promise, readers: 0, settled: false };
      flight = createdFlight;
      this.inFlightPages.set(flightKey, createdFlight);
      void promise.finally(() => {
        createdFlight.settled = true;
        if (this.inFlightPages.get(flightKey) === createdFlight) {
          this.inFlightPages.delete(flightKey);
        }
      }).catch(() => {});
    }

    // Ref-count joined readers so one caller aborting does not fail concurrent
    // non-aborted readers sharing the same underlying flight.
    flight.readers += 1;
    let released = false;
    const releaseReader = (abortReason?: unknown): void => {
      if (released) return;
      released = true;
      flight.readers -= 1;
      if (flight.readers <= 0 && !flight.settled && !flight.controller.signal.aborted) {
        if (this.inFlightPages.get(flightKey) === flight) {
          this.inFlightPages.delete(flightKey);
        }
        flight.controller.abort(abortReason);
      }
    };

    if (!signal) {
      try {
        return await flight.promise;
      } finally {
        releaseReader();
      }
    }

    if (signal.aborted) {
      releaseReader(signal.reason);
      throw signal.reason;
    }

    let onAbort: (() => void) | undefined;
    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        releaseReader(signal.reason);
        reject(signal.reason);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([flight.promise, abortPromise]);
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
      releaseReader();
    }
  }

  /**
   * Bounded passive tail read for PWF3/Connect/local window hydration without
   * waking `agy acp` or reading a full 50+ MB `transcript_full.jsonl`.
   */
  async readHistoryTail(params: {
    sessionId: string;
    protocolSessionId: string;
    rolloutRecords: readonly AcpRolloutRecord[];
    overlayCut: string;
    cwd?: string;
    workspaceAgentSessionId?: string;
    threadStatus: AppServerThreadStatus;
    launchDescriptor?: Pick<AcpLaunchDescriptor, "args" | "env">;
    homeDir?: string;
    replayKit?: AcpReplayKit;
    request: TailRequest;
  }): Promise<{ result: TailResult; stats: AntigravityBrainReadStats } | undefined> {
    const {
      sessionId,
      protocolSessionId,
      rolloutRecords,
      overlayCut,
      cwd,
      workspaceAgentSessionId,
      threadStatus,
      launchDescriptor,
      homeDir,
      replayKit,
      request,
    } = params;
    request.signal.throwIfAborted();

    const resolvedHomeDir = resolveDefaultAntigravityBrainHomeDir({
      launchDescriptor,
      homeDir,
    });
    if (!resolvedHomeDir) {
      return undefined;
    }

    const opened = await this.openBrainTranscript(resolvedHomeDir, protocolSessionId);
    if (!opened) {
      return undefined;
    }
    const { handle, stat, transcriptPath, canonicalConversationDir } = opened;
    const fileSizeBytes = Number(stat.size);
    try {
      const sessionCacheEntry = this.ensureCachedSession({
        transcriptPath,
        stat,
        overlayCut,
        cwd,
        workspaceAgentSessionId,
      });
      const overlay = analyzeAntigravityRolloutRecords(rolloutRecords, workspaceAgentSessionId);
      const hasPrevious = hasNonEmptyPreviousWorkspace(overlay);

      let pageToken: { ino: bigint; endOffset: number; nextPageFirstCreatedAt?: number } | undefined;
      if (request.before?.page !== undefined) {
        pageToken = parseBrainTailPageToken(request.before.page);
        if (!pageToken || pageToken.ino !== stat.ino || pageToken.endOffset > fileSizeBytes) {
          return {
            result: { kind: "unavailable", reason: "changed" },
            stats: { fileSizeBytes, bytesRead: 0, stepsParsed: 0, cacheHit: false, sliced: true },
          };
        }
      }

      const endOffset = pageToken ? pageToken.endOffset : fileSizeBytes;
      const nextPageFirstCreatedAt = pageToken?.nextPageFirstCreatedAt;

      if (endOffset === 0) {
        const previousEntries = hasPrevious
          ? mergePreviousWorkspaceWithSynthetics({
              sessionId,
              cwd,
              threadStatus,
              previousWorkspace: overlay.previousWorkspace,
              syntheticRecords: overlay.syntheticRecords,
              nextPageFirstCreatedAt,
            }).entries
          : [];
        return {
          result: replayTail(request, previousEntries, undefined),
          stats: { fileSizeBytes, bytesRead: 0, stepsParsed: 0, cacheHit: false, sliced: true },
        };
      }

      const tailCacheKey = `${endOffset}:${threadStatus}:${nextPageFirstCreatedAt ?? "-"}`;
      const cachedTail = !request.at ? sessionCacheEntry.tailSlices.get(tailCacheKey) : undefined;
      const cachedTailMatchesCursor =
        cachedTail !== undefined
        && (request.before?.index === undefined
          || (request.before.index <= cachedTail.entries.length
            && (!request.before.boundary
              || (cachedTail.entries[request.before.index] !== undefined
                && brainTailEntryBoundary(cachedTail.entries[request.before.index]!) === request.before.boundary))));
      if (cachedTail && cachedTailMatchesCursor) {
        const older = cachedTail.hasEarlierBytes
          ? formatBrainTailPageToken(stat.ino, cachedTail.startOffset, cachedTail.firstProviderCreatedAt)
          : cachedTail.hasPreviousWorkspacePage
            ? formatBrainTailPageToken(stat.ino, 0, cachedTail.firstProviderCreatedAt)
            : undefined;
        return {
          result: replayTail(request, cachedTail.entries, older),
          stats: {
            fileSizeBytes,
            bytesRead: 0,
            stepsParsed: 0,
            cacheHit: true,
            sliced: cachedTail.startOffset > 0 || cachedTail.endOffset < fileSizeBytes,
          },
        };
      }

      // Point reads (`at`) locate a target item anywhere in the file; normal
      // tail reads scan backwards in bounded root-turn windows sized for ~2
      // entries per turn so typical 20-50 item tails resolve in a single pass.
      let targetRootTurns = request.at
        ? Number.MAX_SAFE_INTEGER
        : Math.max(4, Math.min(32, Math.ceil(request.items / 2)));
      let totalBytesRead = 0;
      let lastStepsParsed = 0;

      while (true) {
        const scan = targetRootTurns === Number.MAX_SAFE_INTEGER
          ? { sliceStartOffset: 0, hasEarlierBytes: false, boundaries: [], bytesScanned: 0 }
          : await scanBrainUserBoundariesBackward({
              handle,
              endOffset,
              targetRootTurns,
              steerDigests: overlay.steerDigests,
              signal: request.signal,
            });
        const read = await readBrainStepsRange({
          handle,
          startOffset: scan.sliceStartOffset,
          endOffset,
          signal: request.signal,
        });
        totalBytesRead += scan.bytesScanned + read.bytesRead;
        lastStepsParsed = read.recognizedSteps;
        const includesStartOfFile = scan.sliceStartOffset === 0;
        const includesEndOfFile = endOffset === fileSizeBytes;
        const normalized = normalizeAntigravityBrainSteps({
          sessionId,
          steps: read.steps,
          overlay,
          cwd,
          workspaceAgentSessionId,
          threadStatus,
          replayKit,
          canonicalConversationDir,
          includesStartOfFile,
          includesEndOfFile,
          includePreviousWorkspace: Boolean(request.at),
          nextPageFirstCreatedAt,
        });
        if (!passesBrainCompletenessCheck({
          recognizedSteps: read.recognizedSteps,
          replay: normalized.replay,
          overlay,
          includesStartOfFile,
          includesEndOfFile,
        })) {
          return undefined;
        }

        // On cache miss with a within-slice `before.boundary`, realign the
        // index against the exact boundary entry so differing window sizes
        // never reject a valid cursor as `"changed"`.
        let effectiveRequest = request;
        let matchedBoundaryIndex = -1;
        if (request.before?.boundary) {
          matchedBoundaryIndex = normalized.replay.entries.findIndex(
            (entry) => brainTailEntryBoundary(entry) === request.before!.boundary,
          );
          if (matchedBoundaryIndex >= 0) {
            effectiveRequest = {
              ...request,
              before: {
                ...request.before,
                index: matchedBoundaryIndex,
              },
            };
          }
        }

        const enoughForRequest = request.before?.boundary
          ? matchedBoundaryIndex >= 0
          : request.before?.index !== undefined
            ? normalized.replay.entries.length > request.before.index
            : normalized.replay.entries.length >= request.items;
        if (includesStartOfFile || enoughForRequest) {
          const hasPreviousWorkspacePage = includesStartOfFile && !request.at && hasPrevious;
          const older = scan.hasEarlierBytes
            ? formatBrainTailPageToken(stat.ino, scan.sliceStartOffset, normalized.firstProviderCreatedAt)
            : hasPreviousWorkspacePage
              ? formatBrainTailPageToken(stat.ino, 0, normalized.firstProviderCreatedAt)
              : undefined;
          sessionCacheEntry.tailSlices.set(tailCacheKey, {
            startOffset: scan.sliceStartOffset,
            endOffset,
            entries: normalized.replay.entries,
            hasEarlierBytes: scan.hasEarlierBytes,
            hasPreviousWorkspacePage,
            firstProviderCreatedAt: normalized.firstProviderCreatedAt,
            fileSizeBytes,
          });
          while (sessionCacheEntry.tailSlices.size > MAX_CACHED_PAGES_PER_SESSION) {
            const oldestKey = sessionCacheEntry.tailSlices.keys().next().value;
            if (oldestKey === undefined) break;
            sessionCacheEntry.tailSlices.delete(oldestKey);
          }
          return {
            result: replayTail(effectiveRequest, normalized.replay.entries, older),
            stats: {
              fileSizeBytes,
              bytesRead: totalBytesRead,
              stepsParsed: lastStepsParsed,
              cacheHit: false,
              sliced: !includesStartOfFile || !includesEndOfFile,
            },
          };
        }
        targetRootTurns = Math.min(targetRootTurns * 2, 64);
        if (targetRootTurns >= 64) {
          targetRootTurns = Number.MAX_SAFE_INTEGER;
        }
      }
    } finally {
      await handle.close();
    }
  }

  private async openBrainTranscript(
    homeDir: string,
    protocolSessionId: string,
  ): Promise<{
    handle: FileHandle;
    stat: BrainFileStat;
    transcriptPath: string;
    canonicalConversationDir: string;
  } | undefined> {
    if (!SAFE_BRAIN_ID_PATTERN.test(protocolSessionId)) {
      return undefined;
    }
    const brainRoot = path.resolve(homeDir, ".gemini", "antigravity-cli", "brain");
    const canonicalBrainRoot = await realpath(brainRoot).catch(() => undefined);
    if (!canonicalBrainRoot) {
      return undefined;
    }
    const conversationDir = path.join(canonicalBrainRoot, protocolSessionId);
    const canonicalConversationDir = await realpath(conversationDir).catch(() => undefined);
    if (!canonicalConversationDir || !isInsideCanonicalRoot(canonicalConversationDir, canonicalBrainRoot)) {
      return undefined;
    }
    const candidate = path.join(
      canonicalConversationDir,
      ".system_generated",
      "logs",
      BRAIN_TRANSCRIPT_FILENAME,
    );
    const transcriptPath = await realpath(candidate).catch(() => undefined);
    if (!transcriptPath || !isInsideCanonicalRoot(transcriptPath, canonicalConversationDir)) {
      return undefined;
    }
    const opened = await openSafeRegularFile(transcriptPath).catch(() => undefined);
    if (!opened) {
      return undefined;
    }
    try {
      const bigStat = await opened.handle.stat({ bigint: true });
      if (!bigStat.isFile() || bigStat.size === 0n) {
        await opened.handle.close();
        return undefined;
      }
      return {
        handle: opened.handle,
        stat: {
          ino: bigStat.ino,
          size: bigStat.size,
          mtimeNs: bigStat.mtimeNs,
          ctimeNs: bigStat.ctimeNs,
        },
        transcriptPath,
        canonicalConversationDir,
      };
    } catch {
      await opened.handle.close().catch(() => undefined);
      return undefined;
    }
  }

  private getValidCachedSession(params: {
    transcriptPath: string;
    stat: BrainFileStat;
    overlayCut: string;
    cwd?: string;
    workspaceAgentSessionId?: string;
  }): CachedBrainSession | undefined {
    const existing = this.sessionCache.get(params.transcriptPath);
    if (!existing) return undefined;
    if (
      !sameBrainStat(existing.stat, params.stat)
      || existing.overlayCut !== params.overlayCut
      || existing.cwd !== params.cwd
      || existing.workspaceAgentSessionId !== params.workspaceAgentSessionId
    ) {
      this.sessionCache.delete(params.transcriptPath);
      return undefined;
    }
    // Refresh LRU position.
    this.sessionCache.delete(params.transcriptPath);
    this.sessionCache.set(params.transcriptPath, existing);
    return existing;
  }

  private ensureCachedSession(params: {
    transcriptPath: string;
    stat: BrainFileStat;
    overlayCut: string;
    cwd?: string;
    workspaceAgentSessionId?: string;
  }): CachedBrainSession {
    const existing = this.getValidCachedSession(params);
    if (existing) return existing;
    const created: CachedBrainSession = {
      stat: params.stat,
      overlayCut: params.overlayCut,
      cwd: params.cwd,
      workspaceAgentSessionId: params.workspaceAgentSessionId,
      cursorToOffset: new Map(),
      pages: new Map(),
      tailSlices: new Map(),
    };
    this.sessionCache.set(params.transcriptPath, created);
    while (this.sessionCache.size > MAX_CACHED_BRAIN_SESSIONS) {
      const oldest = this.sessionCache.keys().next().value;
      if (oldest === undefined) break;
      this.sessionCache.delete(oldest);
    }
    return created;
  }

  private storeCachedPage(
    session: CachedBrainSession,
    pageKey: string,
    result: AntigravityBrainPageResult,
  ): void {
    session.pages.delete(pageKey);
    session.pages.set(pageKey, {
      replay: result.replay,
      ...(result.followingTurn ? { followingTurn: result.followingTurn } : {}),
      fileSizeBytes: result.stats.fileSizeBytes,
      sliced: result.stats.sliced,
    });
    while (session.pages.size > MAX_CACHED_PAGES_PER_SESSION) {
      const oldest = session.pages.keys().next().value;
      if (oldest === undefined) break;
      session.pages.delete(oldest);
    }
  }
}
