import { realpath, type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerThreadActivityDetail,
  AppServerThreadActivityEntry,
  AppServerThreadActivityStatus,
  AppServerThreadEntry,
  AppServerThreadMessageEntry,
  AppServerThreadReasoningEntry,
  AppServerThreadReplay,
  AppServerThreadStatus,
} from "@pwragent/shared/contracts/normalized-app-server";
import { openSafeRegularFile } from "../host-path-safety";

const SUB_AGENT_TURN = { id: "antigravity-subagent" };
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_BRAIN_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const MAX_HEAD_SENDER_BYTES = 64 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 64 * 1024;
const LAUNCH_TIME_DISAMBIGUATION_WINDOW_MS = 60_000;
const TRANSCRIPT_FILENAMES = ["transcript_full.jsonl", "transcript.jsonl"] as const;
const CREATED_SUBAGENT_PREFIX_PATTERN = /^Created the following subagent:\s*/u;
const SYSTEM_MESSAGE_OPEN_TAG = "<SYSTEM_MESSAGE>";
const SYSTEM_MESSAGE_CLOSE_TAG = "</SYSTEM_MESSAGE>";
const SYSTEM_MESSAGE_HEADER_PATTERN = /^\[Message\]([^\r\n]*?)\bcontent=([\s\S]*)$/u;
const SYSTEM_MESSAGE_CONTENT_FALLBACK_PATTERN = /\bcontent=([\s\S]*)$/u;
const SYSTEM_MESSAGE_SENDER_PATTERN = /\bsender=([^\s\]]+)/u;
const GENERIC_SUBAGENT_TYPES = new Set(["general-purpose", "general", "default", "self"]);

/**
 * Raised when the resolved child conversation is the parent itself or is
 * already registered as a separate PwrAgent thread. Callers must propagate
 * this instead of masking it with a transient unavailability error.
 */
export class AntigravitySeparateThreadError extends Error {}

export type AntigravityTranscriptToolCall = {
  name: string;
  args?: Record<string, unknown>;
};

export type AntigravityTranscriptStep = {
  step_index?: number;
  source?: string;
  type?: string;
  status?: string;
  created_at?: string;
  content?: string;
  thinking?: string;
  tool_calls?: AntigravityTranscriptToolCall[];
  exit_code?: number;
  error?: string;
  model?: string;
};

export type AntigravitySubAgentLaunch = {
  conversationId: string;
  role?: string;
  typeName?: string;
  prompt?: string;
  model?: string;
  stepIndex: number;
  createdAt?: number;
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function parseTimestamp(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isInsideCanonicalRoot(candidatePath: string, canonicalRoot: string): boolean {
  const relative = path.relative(canonicalRoot, candidatePath);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

function parseStepLine(trimmed: string): AntigravityTranscriptStep | undefined {
  try {
    const parsed: unknown = JSON.parse(trimmed);
    const record = asRecord(parsed);
    if (!record) return undefined;
    const rawToolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : undefined;
    const toolCalls = rawToolCalls?.flatMap((raw): AntigravityTranscriptToolCall[] => {
      const call = asRecord(raw);
      const name = readTrimmedString(call?.name);
      if (!name) return [];
      const args = asRecord(call?.args);
      return [{ name, ...(args ? { args } : {}) }];
    });
    return {
      ...(typeof record.step_index === "number" ? { step_index: record.step_index } : {}),
      ...(typeof record.source === "string" ? { source: record.source } : {}),
      ...(typeof record.type === "string" ? { type: record.type } : {}),
      ...(typeof record.status === "string" ? { status: record.status } : {}),
      ...(typeof record.created_at === "string" ? { created_at: record.created_at } : {}),
      ...(typeof record.content === "string" ? { content: record.content } : {}),
      ...(typeof record.thinking === "string" ? { thinking: record.thinking } : {}),
      ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      ...(typeof record.exit_code === "number" ? { exit_code: record.exit_code } : {}),
      ...(typeof record.error === "string" ? { error: record.error } : {}),
      ...(typeof record.model === "string" ? { model: record.model } : {}),
    };
  } catch {
    // Live sub-agent logs may have a partial trailing line while being flushed.
    return undefined;
  }
}

/** Parses one Antigravity JSONL transcript, skipping blank or mid-write malformed lines. */
export function parseAntigravityTranscriptJsonl(text: string): AntigravityTranscriptStep[] {
  const steps: AntigravityTranscriptStep[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const step = parseStepLine(trimmed);
    if (step) steps.push(step);
  }
  return steps;
}

type PendingLaunchToolCall = {
  call: AntigravityTranscriptToolCall;
  stepIndex: number;
  createdAt?: number;
};

function applyLaunchStep(
  step: AntigravityTranscriptStep,
  fallbackIndex: number,
  pendingToolCalls: PendingLaunchToolCall[],
  launches: AntigravitySubAgentLaunch[],
): void {
  const stepIndex = step.step_index ?? fallbackIndex;
  const createdAt = parseTimestamp(step.created_at);
  if (step.type === "PLANNER_RESPONSE") {
    pendingToolCalls.length = 0;
    for (const call of step.tool_calls ?? []) {
      pendingToolCalls.push({ call, stepIndex, createdAt });
    }
    return;
  }
  if (step.type === "GENERIC" && pendingToolCalls.length > 0) {
    const pending = pendingToolCalls.shift()!;
    if (pending.call.name !== "invoke_subagent") return;
    if (step.status && step.status !== "DONE") return;
    if (!step.content) return;
    const conversationId = parseCreatedSubAgentConversationId(step.content);
    if (!conversationId) return;
    const args = pending.call.args;
    const role = readTrimmedString(args?.Role ?? args?.role ?? args?.name ?? args?.description);
    const typeName = readTrimmedString(args?.TypeName ?? args?.typeName ?? args?.subagent_type ?? args?.type);
    const prompt = readTrimmedString(args?.Prompt ?? args?.prompt);
    const rawModel = readTrimmedString(args?.Model ?? args?.model);
    const model = rawModel && rawModel.toLowerCase() !== "inherit" ? rawModel : undefined;
    launches.push({
      conversationId,
      ...(role ? { role } : {}),
      ...(typeName ? { typeName } : {}),
      ...(prompt ? { prompt } : {}),
      ...(model ? { model } : {}),
      stepIndex: pending.stepIndex,
      ...(pending.createdAt !== undefined ? { createdAt: pending.createdAt } : {}),
    });
    return;
  }
  if (step.type === "USER_INPUT") {
    pendingToolCalls.length = 0;
  }
}

/**
 * Extracts `invoke_subagent` launches from a parent conversation transcript,
 * pairing each tool call positionally with its following `GENERIC` result.
 */
export function extractAntigravitySubAgentLaunches(
  steps: readonly AntigravityTranscriptStep[],
): AntigravitySubAgentLaunch[] {
  const launches: AntigravitySubAgentLaunch[] = [];
  const pendingToolCalls: PendingLaunchToolCall[] = [];
  for (const [index, step] of steps.entries()) {
    applyLaunchStep(step, index, pendingToolCalls, launches);
  }
  return launches;
}

/**
 * Fast JSONL scanner for parent `invoke_subagent` launches. Skips `JSON.parse`
 * on ordinary non-subagent lines when no `invoke_subagent` batch is pending,
 * keeping large parent transcript scans cheap on the main thread while staying
 * behaviorally identical to `extractAntigravitySubAgentLaunches(parseAntigravityTranscriptJsonl(text))`.
 */
export function extractAntigravitySubAgentLaunchesFromJsonl(
  text: string,
  stats?: { linesParsed: number },
): AntigravitySubAgentLaunch[] {
  const launches: AntigravitySubAgentLaunch[] = [];
  const pendingToolCalls: PendingLaunchToolCall[] = [];
  let hasPendingInvoke = false;
  let validLineIndex = 0;
  let start = 0;
  while (start <= text.length) {
    let end = text.indexOf("\n", start);
    if (end < 0) end = text.length;
    const rawLine = end > start && text.charCodeAt(end - 1) === 13
      ? text.slice(start, end - 1)
      : text.slice(start, end);
    start = end + 1;

    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    // When no invoke_subagent result is awaited, only lines mentioning
    // `invoke_subagent` (or Unicode-escaped tool names) can open a launch batch.
    if (!hasPendingInvoke && !trimmed.includes("invoke_subagent") && !trimmed.includes("\\u")) {
      validLineIndex += 1;
      continue;
    }

    const step = parseStepLine(trimmed);
    if (stats) stats.linesParsed += 1;
    if (!step) continue;

    if (step.type === "PLANNER_RESPONSE") {
      const hasInvoke = (step.tool_calls ?? []).some((call) => call.name === "invoke_subagent");
      if (!hasInvoke) {
        pendingToolCalls.length = 0;
        hasPendingInvoke = false;
        validLineIndex += 1;
        continue;
      }
    }

    applyLaunchStep(step, validLineIndex, pendingToolCalls, launches);
    hasPendingInvoke = pendingToolCalls.some((item) => item.call.name === "invoke_subagent");
    validLineIndex += 1;
  }
  return launches;
}

function extractLeadingJsonObject(text: string): string | undefined {
  if (!text.startsWith("{")) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === "\"") {
        inString = false;
      }
      continue;
    }
    if (ch === "\"") {
      inString = true;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(0, index + 1);
      }
    }
  }
  return undefined;
}

function parseCreatedSubAgentConversationId(content: string): string | undefined {
  const stripped = stripGenericTimestamps(content);
  const prefixMatch = CREATED_SUBAGENT_PREFIX_PATTERN.exec(stripped);
  if (!prefixMatch) return undefined;
  const jsonText = extractLeadingJsonObject(stripped.slice(prefixMatch[0].length));
  if (!jsonText) return undefined;
  try {
    const parsed: unknown = JSON.parse(jsonText);
    const id = readTrimmedString(asRecord(parsed)?.conversationId);
    return id && UUID_PATTERN.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

function normalizePromptComparison(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function promptMatchesCardTask(prompt: string | undefined, cardTask: string | undefined): boolean {
  if (!prompt || !cardTask) return false;
  const normalizedPrompt = normalizePromptComparison(prompt);
  const normalizedTask = normalizePromptComparison(cardTask);
  if (!normalizedTask) return false;
  if (normalizedPrompt === normalizedTask) return true;
  // `truncateSubAgentText` truncates `task` to 360 chars with trailing `"..."`
  // (also accept Unicode `"…"` for compatibility with callers/tests).
  if (normalizedTask.endsWith("...")) {
    const prefix = normalizedTask.slice(0, -3).trim();
    return prefix.length > 0 && normalizedPrompt.startsWith(prefix);
  }
  if (normalizedTask.endsWith("…")) {
    const prefix = normalizedTask.slice(0, -1).trim();
    return prefix.length > 0 && normalizedPrompt.startsWith(prefix);
  }
  return false;
}

function isDistinctType(value: string | undefined): boolean {
  return value !== undefined && !GENERIC_SUBAGENT_TYPES.has(value.trim().toLowerCase());
}

/**
 * Matches an Antigravity sub-agent card against launches extracted from the
 * parent transcript.
 *
 * Rules:
 * - A known UUID `subAgentId` matches only that exact launch UUID (never falls
 *   through to a different sibling via heuristics).
 * - Launches whose role, type, or prompt contradict the card are disqualified.
 * - Matches require identifying metadata (role or prompt), never generic
 *   `agentRole` alone or bare timestamp proximity.
 * - Tied candidates are disambiguated by timestamp only when one candidate is
 *   strictly closest within 60 s; ambiguous ties return `undefined`.
 */
export function matchAntigravitySubAgentLaunch(params: {
  launches: readonly AntigravitySubAgentLaunch[];
  subAgentId: string;
  card?: Pick<ThreadSubAgentSummary, "agentName" | "agentRole" | "displayTitle"> & {
    task?: string;
    createdAt?: number;
  };
}): AntigravitySubAgentLaunch | undefined {
  const { launches, subAgentId, card } = params;
  if (launches.length === 0) return undefined;
  if (UUID_PATTERN.test(subAgentId)) {
    const target = subAgentId.toLowerCase();
    return launches.find((launch) => launch.conversationId.toLowerCase() === target);
  }
  if (!card) {
    return launches.length === 1 ? launches[0] : undefined;
  }

  const cardRole = readTrimmedString(card.agentName ?? card.displayTitle);
  const cardType = readTrimmedString(card.agentRole);
  const cardTask = readTrimmedString(card.task);

  const scored: Array<{
    launch: AntigravitySubAgentLaunch;
    score: number;
    timeDistance: number;
  }> = [];

  for (const launch of launches) {
    const roleMatch = Boolean(cardRole && (
      launch.role === cardRole
      || (!launch.role && isDistinctType(launch.typeName) && launch.typeName === cardRole)
    ));
    // Reject explicit contradictions so a missing/failed sibling never binds
    // onto another worker's launch.
    if (cardRole && launch.role && launch.role !== cardRole) {
      continue;
    }
    if (cardType && launch.typeName && launch.typeName !== cardType) {
      continue;
    }
    const promptMatch = promptMatchesCardTask(launch.prompt, cardTask);
    if (cardTask && launch.prompt && !promptMatch) {
      continue;
    }
    if (!roleMatch && !promptMatch) {
      continue;
    }

    let score = 0;
    if (roleMatch) score += 4;
    if (cardType && launch.typeName === cardType) score += 2;
    if (promptMatch) score += 6;

    const timeDistance = launch.createdAt !== undefined && card.createdAt !== undefined
      ? Math.abs(launch.createdAt - card.createdAt)
      : Number.POSITIVE_INFINITY;
    scored.push({ launch, score, timeDistance });
  }

  if (scored.length === 0) return undefined;

  const bestScore = Math.max(...scored.map((item) => item.score));
  const best = scored.filter((item) => item.score === bestScore);
  if (best.length === 1) {
    return best[0]!.launch;
  }

  // Multiple launches share the same best metadata score: only pick one when
  // timestamp proximity uniquely identifies a nearby launch.
  const ranked = [...best].sort((left, right) => left.timeDistance - right.timeDistance);
  const closest = ranked[0]!;
  const second = ranked[1]!;
  if (
    Number.isFinite(closest.timeDistance)
    && closest.timeDistance <= LAUNCH_TIME_DISAMBIGUATION_WINDOW_MS
    && closest.timeDistance < second.timeDistance
  ) {
    return closest.launch;
  }
  return undefined;
}

function parseSystemMessage(content: string): { sender?: string; body?: string } {
  const openIndex = content.indexOf(SYSTEM_MESSAGE_OPEN_TAG);
  const closeIndex = openIndex >= 0 ? content.lastIndexOf(SYSTEM_MESSAGE_CLOSE_TAG) : -1;
  const envelope = openIndex >= 0 && closeIndex > openIndex
    ? content.slice(openIndex + SYSTEM_MESSAGE_OPEN_TAG.length, closeIndex).trim()
    : content.trim();
  const headerMatch = SYSTEM_MESSAGE_HEADER_PATTERN.exec(envelope);
  if (headerMatch) {
    // Only extract `sender=` from the `[Message]` header attributes preceding `content=`,
    // never from arbitrary message body text.
    const sender = SYSTEM_MESSAGE_SENDER_PATTERN.exec(headerMatch[1] ?? "")?.[1];
    const body = readTrimmedString(headerMatch[2]);
    return {
      ...(sender ? { sender } : {}),
      ...(body ? { body } : {}),
    };
  }
  const body = readTrimmedString(SYSTEM_MESSAGE_CONTENT_FALLBACK_PATTERN.exec(envelope)?.[1]);
  return {
    ...(body ? { body } : {}),
  };
}

function isBackgroundTaskSystemMessage(sender: string | undefined): boolean {
  return Boolean(sender && sender.includes("/task-"));
}

function hasParentSender(
  steps: readonly AntigravityTranscriptStep[],
  normalizedParentIds: ReadonlySet<string>,
): boolean {
  for (const step of steps) {
    if (step.type !== "SYSTEM_MESSAGE" || !step.content) continue;
    const { sender } = parseSystemMessage(step.content);
    if (sender && normalizedParentIds.has(sender.toLowerCase())) return true;
    break;
  }
  return false;
}

function stripGenericTimestamps(content: string): string {
  return content
    .replace(/^Created At:.*\r?\n(?:Completed At:.*\r?\n)?/u, "")
    .trim();
}

function truncateToolOutput(output: string): string {
  if (output.length <= MAX_TOOL_OUTPUT_CHARS) {
    return output;
  }
  return `${output.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n\n[Output truncated at ${MAX_TOOL_OUTPUT_CHARS.toLocaleString("en-US")} characters]`;
}

function toolLabel(call: AntigravityTranscriptToolCall): {
  kind: AppServerThreadActivityDetail["kind"];
  label: string;
  filePath?: string;
  command?: string;
} {
  const args = call.args;
  switch (call.name) {
    case "read_file": {
      const filePath = readTrimmedString(args?.Path ?? args?.path);
      return {
        kind: "read",
        label: filePath ? `Read ${path.basename(filePath)}` : "Read file",
        ...(filePath ? { filePath } : {}),
      };
    }
    case "edit_file": {
      const filePath = readTrimmedString(args?.Path ?? args?.path);
      return {
        kind: "write",
        label: filePath ? `Edit ${path.basename(filePath)}` : "Edit file",
        ...(filePath ? { filePath } : {}),
      };
    }
    case "write_file": {
      const filePath = readTrimmedString(args?.Path ?? args?.path);
      return {
        kind: "write",
        label: filePath ? `Write ${path.basename(filePath)}` : "Write file",
        ...(filePath ? { filePath } : {}),
      };
    }
    case "run_command": {
      const command = readTrimmedString(args?.CommandLine ?? args?.command);
      const summary = readTrimmedString(args?.toolSummary);
      return {
        kind: "command",
        label: summary ?? (command ? `Run ${command}` : "Run command"),
        ...(command ? { command } : {}),
      };
    }
    case "search_web": {
      const query = readTrimmedString(args?.query);
      return {
        kind: "read",
        label: query ? `Search: ${query}` : "Search web",
      };
    }
    case "send_message": {
      return {
        kind: "read",
        label: "Send message to parent",
      };
    }
    default: {
      return {
        kind: "read",
        label: call.name,
      };
    }
  }
}

function buildToolActivity(params: {
  id: string;
  call: AntigravityTranscriptToolCall;
  createdAt?: number;
}): AppServerThreadActivityEntry {
  const { id, call, createdAt } = params;
  const { kind, label, filePath, command } = toolLabel(call);
  const status: AppServerThreadActivityStatus = "in_progress";
  const detail: AppServerThreadActivityDetail = call.name === "run_command" && command
    ? {
        id: `${id}:detail`,
        kind: "command",
        label,
        status,
        command: {
          displayCommand: command,
          rawCommand: command,
          source: "shell",
        },
      }
    : call.name === "send_message" && readTrimmedString(call.args?.Message)
      ? {
          id: `${id}:detail`,
          kind,
          label,
          status,
          markdown: readTrimmedString(call.args?.Message),
        }
      : {
          id: `${id}:detail`,
          kind,
          label,
          status,
          ...(filePath ? { path: filePath } : {}),
        };
  return {
    type: "activity",
    id,
    summary: label,
    status,
    details: [detail],
    ...(createdAt !== undefined ? { createdAt } : {}),
    turn: SUB_AGENT_TURN,
  };
}

function resolveToolActivityStatus(result: AntigravityTranscriptStep): AppServerThreadActivityStatus {
  const normalized = result.status?.trim().toUpperCase();
  if (
    normalized === "RUNNING"
    || normalized === "PENDING"
    || normalized === "IN_PROGRESS"
    || normalized === "WAITING"
  ) {
    return "in_progress";
  }
  if (normalized === "CANCELLED" || normalized === "CANCELED") {
    return "cancelled";
  }
  if (
    normalized === "ERROR"
    || normalized === "FAILED"
    || (typeof result.exit_code === "number" && result.exit_code !== 0)
  ) {
    return "failed";
  }
  return "completed";
}

function completeToolActivity(
  entry: AppServerThreadActivityEntry,
  result: AntigravityTranscriptStep,
): AppServerThreadActivityEntry {
  const status = resolveToolActivityStatus(result);
  const outputParts = [
    result.error ? `Error: ${result.error}` : undefined,
    result.content ? stripGenericTimestamps(result.content) : undefined,
  ].filter((part): part is string => Boolean(part));
  const rawOutput = outputParts.join("\n\n");
  const output = rawOutput ? truncateToolOutput(rawOutput) : "";
  const first = entry.details[0];
  if (!first) {
    return { ...entry, status };
  }
  if (first.command) {
    return {
      ...entry,
      status,
      details: [{
        ...first,
        status,
        command: {
          ...first.command,
          ...(output ? { output } : {}),
          ...(typeof result.exit_code === "number" ? { exitCode: result.exit_code } : {}),
        },
      }],
    };
  }
  const completedFirst: AppServerThreadActivityDetail = { ...first, status };
  const details: AppServerThreadActivityDetail[] = output
    ? [
        completedFirst,
        {
          id: `${entry.id}:output`,
          kind: first.kind,
          label: `${entry.summary} output`,
          markdown: output,
          status,
        },
      ]
    : [completedFirst];
  return { ...entry, status, details };
}

/**
 * Converts an Antigravity child conversation's JSONL steps into read-only
 * transcript entries for `SubAgentTranscriptWindow`.
 */
export function antigravitySubAgentTranscriptEntries(
  steps: readonly AntigravityTranscriptStep[],
  options: { running: boolean },
): AppServerThreadEntry[] {
  const entries: AppServerThreadEntry[] = [];
  const usedIds = new Set<string>();
  const uniqueId = (base: string): string => {
    if (!usedIds.has(base)) {
      usedIds.add(base);
      return base;
    }
    let suffix = 2;
    while (usedIds.has(`${base}:${suffix}`)) suffix += 1;
    const candidate = `${base}:${suffix}`;
    usedIds.add(candidate);
    return candidate;
  };
  let pendingTools: Array<{ index: number; call: AntigravityTranscriptToolCall }> = [];

  for (const [fallbackIndex, step] of steps.entries()) {
    const stepIndex = step.step_index ?? fallbackIndex;
    const createdAt = parseTimestamp(step.created_at);

    if (step.type === "USER_INPUT") {
      pendingTools = [];
      const text = readTrimmedString(step.content);
      if (text) {
        const message: AppServerThreadMessageEntry = {
          type: "message",
          id: uniqueId(`agy-sa-user:${stepIndex}`),
          role: "user",
          text,
          turn: SUB_AGENT_TURN,
          ...(createdAt !== undefined ? { createdAt } : {}),
        };
        entries.push(message);
      }
      continue;
    }

    if (step.type === "SYSTEM_MESSAGE") {
      // Do not clear `pendingTools`: task completions or peer notifications can
      // interleave between a `PLANNER_RESPONSE` and sibling `GENERIC` steps.
      const { sender, body } = step.content ? parseSystemMessage(step.content) : {};
      if (body) {
        if (isBackgroundTaskSystemMessage(sender)) {
          const activityId = uniqueId(`agy-sa-task:${stepIndex}`);
          const activity: AppServerThreadActivityEntry = {
            type: "activity",
            id: activityId,
            summary: "Background task result",
            status: "completed",
            details: [{
              id: `${activityId}:detail`,
              kind: "command",
              label: "Background task result",
              markdown: truncateToolOutput(body),
              status: "completed",
            }],
            ...(createdAt !== undefined ? { createdAt } : {}),
            turn: SUB_AGENT_TURN,
          };
          entries.push(activity);
        } else {
          const message: AppServerThreadMessageEntry = {
            type: "message",
            id: uniqueId(`agy-sa-system:${stepIndex}`),
            role: "user",
            text: body,
            turn: SUB_AGENT_TURN,
            ...(createdAt !== undefined ? { createdAt } : {}),
          };
          entries.push(message);
        }
      }
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      pendingTools = [];
      const thinking = readTrimmedString(step.thinking);
      if (thinking) {
        const reasoning: AppServerThreadReasoningEntry = {
          type: "reasoning",
          id: uniqueId(`agy-sa-reasoning:${stepIndex}`),
          summary: [],
          content: [thinking],
          status: "completed",
          turn: SUB_AGENT_TURN,
          ...(createdAt !== undefined ? { createdAt } : {}),
        };
        entries.push(reasoning);
      }
      const text = readTrimmedString(step.content);
      if (text) {
        const message: AppServerThreadMessageEntry = {
          type: "message",
          id: uniqueId(`agy-sa-assistant:${stepIndex}`),
          role: "assistant",
          text,
          turn: SUB_AGENT_TURN,
          ...(createdAt !== undefined ? { createdAt } : {}),
        };
        entries.push(message);
      }
      for (const [callIndex, call] of (step.tool_calls ?? []).entries()) {
        const activity = buildToolActivity({
          id: uniqueId(`agy-sa-tool:${stepIndex}:${callIndex}`),
          call,
          createdAt,
        });
        pendingTools.push({ index: entries.length, call });
        entries.push(activity);
      }
      continue;
    }

    if (step.type === "GENERIC" && pendingTools.length > 0) {
      const pending = pendingTools.shift()!;
      const existing = entries[pending.index];
      if (existing?.type === "activity") {
        entries[pending.index] = completeToolActivity(existing, step);
      }
    }
  }

  if (options.running) {
    return entries;
  }
  return entries.map((entry) => {
    if (entry.type !== "activity" || entry.status !== "in_progress") {
      return entry;
    }
    return {
      ...entry,
      status: "completed",
      details: entry.details.map(({ status: _unknown, ...detail }) => detail),
    };
  });
}

function buildReplay(
  entries: AppServerThreadEntry[],
  threadStatus: AppServerThreadStatus,
): AppServerThreadReplay {
  const messages = entries.filter(
    (entry): entry is AppServerThreadMessageEntry => entry.type === "message",
  );
  return {
    entries,
    messages,
    lastUserMessage: messages.findLast((entry) => entry.role === "user")?.text,
    lastAssistantMessage: messages.findLast((entry) => entry.role === "assistant")?.text,
    pagination: { supportsPagination: false, hasPreviousPage: false },
    threadStatus,
  };
}

async function readExactSlice(
  handle: FileHandle,
  offset: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(buffer, totalRead, length - totalRead, offset + totalRead);
    if (bytesRead === 0) break;
    totalRead += bytesRead;
  }
  return totalRead === length ? buffer : buffer.subarray(0, totalRead);
}

type BoundedTranscriptRead = {
  text: string;
  /** Head prefix read from byte 0 when `text` was tail-truncated. */
  headText?: string;
};

async function readBoundedTranscriptCandidates(
  canonicalBrainRoot: string,
  conversationId: string,
  options?: { includeHeadOnTruncate?: boolean },
): Promise<BoundedTranscriptRead[]> {
  if (!SAFE_BRAIN_ID_PATTERN.test(conversationId)) return [];
  const conversationDir = path.join(canonicalBrainRoot, conversationId);
  const canonicalConversationDir = await realpath(conversationDir).catch(() => undefined);
  if (!canonicalConversationDir || !isInsideCanonicalRoot(canonicalConversationDir, canonicalBrainRoot)) {
    return [];
  }
  const results: BoundedTranscriptRead[] = [];
  for (const filename of TRANSCRIPT_FILENAMES) {
    const candidate = path.join(canonicalConversationDir, ".system_generated", "logs", filename);
    const resolved = await realpath(candidate).catch(() => undefined);
    if (!resolved || !isInsideCanonicalRoot(resolved, canonicalConversationDir)) {
      continue;
    }
    const opened = await openSafeRegularFile(resolved).catch(() => undefined);
    if (!opened) continue;
    const { handle, stats } = opened;
    try {
      if (stats.size === 0) continue;
      const readLength = Math.min(stats.size, MAX_TRANSCRIPT_BYTES);
      const offset = Math.max(0, stats.size - readLength);
      const tailBytes = await readExactSlice(handle, offset, readLength);
      let text = tailBytes.toString("utf8");
      let headText: string | undefined;
      if (offset > 0) {
        // Drop the partial first line when reading the tail of a huge log.
        const newline = text.indexOf("\n");
        text = newline >= 0 ? text.slice(newline + 1) : "";
        if (options?.includeHeadOnTruncate) {
          const headBytes = await readExactSlice(handle, 0, Math.min(stats.size, MAX_HEAD_SENDER_BYTES));
          headText = headBytes.toString("utf8");
        }
      }
      results.push({ text, ...(headText !== undefined ? { headText } : {}) });
    } finally {
      await handle.close();
    }
  }
  return results;
}

/**
 * Reads an Antigravity native sub-agent transcript from the local Antigravity
 * brain directory, strictly authorized by the parent conversation's
 * `invoke_subagent` records (or, if unavailable, the child's `sender` field).
 */
export async function readAntigravitySubAgentTranscript(params: {
  parentIds: readonly string[];
  subAgentId: string;
  card?: Pick<ThreadSubAgentSummary, "agentName" | "agentRole" | "displayTitle"> & {
    task?: string;
    createdAt?: number;
  };
  running: boolean;
  homeDir?: string;
  isRegisteredConversation?: (id: string) => boolean;
}): Promise<AppServerThreadReplay> {
  const homeDir = params.homeDir ?? os.homedir();
  const brainRoot = path.resolve(homeDir, ".gemini", "antigravity-cli", "brain");
  const canonicalBrainRoot = await realpath(brainRoot).catch(() => undefined);
  if (!canonicalBrainRoot) {
    throw new Error("Antigravity has no saved conversation for this sub-agent.");
  }

  const validParentIds = [...new Set(
    params.parentIds.filter((id) => SAFE_BRAIN_ID_PATTERN.test(id)),
  )];
  const normalizedParentIds = new Set(validParentIds.map((id) => id.toLowerCase()));
  let childConversationId: string | undefined;
  let verifiedByParentLaunch = false;

  for (const parentId of validParentIds) {
    const parentReads = await readBoundedTranscriptCandidates(canonicalBrainRoot, parentId);
    for (const parentRead of parentReads) {
      const launches = extractAntigravitySubAgentLaunchesFromJsonl(parentRead.text);
      const matched = matchAntigravitySubAgentLaunch({
        launches,
        subAgentId: params.subAgentId,
        card: params.card,
      });
      if (matched) {
        childConversationId = matched.conversationId;
        verifiedByParentLaunch = true;
        break;
      }
    }
    if (childConversationId) break;
  }

  if (!childConversationId && UUID_PATTERN.test(params.subAgentId)) {
    childConversationId = params.subAgentId;
  }

  if (!childConversationId) {
    throw new Error("Antigravity has no saved conversation for this sub-agent.");
  }
  const normalizedChildId = childConversationId.toLowerCase();
  if (
    normalizedParentIds.has(normalizedChildId)
    || params.isRegisteredConversation?.(normalizedChildId)
  ) {
    throw new AntigravitySeparateThreadError("This conversation is now a separate thread.");
  }

  const childReads = await readBoundedTranscriptCandidates(canonicalBrainRoot, childConversationId, {
    includeHeadOnTruncate: !verifiedByParentLaunch,
  });
  // Recheck registration after async file I/O so a thread registered while the
  // log was being read is never served as a sub-agent transcript.
  if (params.isRegisteredConversation?.(normalizedChildId)) {
    throw new AntigravitySeparateThreadError("This conversation is now a separate thread.");
  }
  for (const childRead of childReads) {
    const childSteps = parseAntigravityTranscriptJsonl(childRead.text);
    if (childSteps.length === 0) continue;
    if (!verifiedByParentLaunch) {
      const senderSteps = childRead.headText !== undefined
        ? parseAntigravityTranscriptJsonl(childRead.headText)
        : childSteps;
      if (!hasParentSender(senderSteps, normalizedParentIds)) {
        continue;
      }
    }
    const entries = antigravitySubAgentTranscriptEntries(childSteps, { running: params.running });
    if (entries.length === 0) continue;
    return buildReplay(entries, params.running ? "active" : "idle");
  }

  throw new Error("Antigravity has no saved conversation for this sub-agent.");
}
