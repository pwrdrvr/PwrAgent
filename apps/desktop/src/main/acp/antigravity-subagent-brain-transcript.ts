import { open, realpath } from "node:fs/promises";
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
import { SAFE_READ_OPEN_FLAGS } from "../host-path-safety";

const SUB_AGENT_TURN = { id: "antigravity-subagent" };
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_BRAIN_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;
const MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const TRANSCRIPT_FILENAMES = ["transcript_full.jsonl", "transcript.jsonl"] as const;
const CREATED_SUBAGENT_PATTERN = /Created the following subagent:\s*(\{[\s\S]*?\})/u;
const SYSTEM_MESSAGE_ENVELOPE_PATTERN = /<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/u;
const SYSTEM_MESSAGE_CONTENT_PATTERN = /\bcontent=([\s\S]*)$/u;
const SYSTEM_MESSAGE_SENDER_PATTERN = /\bsender=([A-Za-z0-9_-]+)/u;
const GENERIC_SUBAGENT_TYPES = new Set(["general-purpose", "general", "default", "self"]);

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

/** Parses one Antigravity JSONL transcript, skipping blank or mid-write malformed lines. */
export function parseAntigravityTranscriptJsonl(text: string): AntigravityTranscriptStep[] {
  const steps: AntigravityTranscriptStep[] = [];
  for (const line of text.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const record = asRecord(parsed);
      if (!record) continue;
      const rawToolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : undefined;
      const toolCalls = rawToolCalls?.flatMap((raw): AntigravityTranscriptToolCall[] => {
        const call = asRecord(raw);
        const name = readTrimmedString(call?.name);
        if (!name) return [];
        const args = asRecord(call?.args);
        return [{ name, ...(args ? { args } : {}) }];
      });
      steps.push({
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
      });
    } catch {
      // Live sub-agent logs may have a partial trailing line while being flushed.
    }
  }
  return steps;
}

/**
 * Extracts `invoke_subagent` launches from a parent conversation transcript,
 * pairing each tool call positionally with its following `GENERIC` result.
 */
export function extractAntigravitySubAgentLaunches(
  steps: readonly AntigravityTranscriptStep[],
): AntigravitySubAgentLaunch[] {
  const launches: AntigravitySubAgentLaunch[] = [];
  let pendingToolCalls: Array<{
    call: AntigravityTranscriptToolCall;
    stepIndex: number;
    createdAt?: number;
  }> = [];

  for (const [index, step] of steps.entries()) {
    const stepIndex = step.step_index ?? index;
    const createdAt = parseTimestamp(step.created_at);
    if (step.type === "PLANNER_RESPONSE") {
      pendingToolCalls = (step.tool_calls ?? []).map((call) => ({
        call,
        stepIndex,
        createdAt,
      }));
      continue;
    }
    if (step.type === "GENERIC" && pendingToolCalls.length > 0) {
      const pending = pendingToolCalls.shift()!;
      if (pending.call.name !== "invoke_subagent") continue;
      if (step.status === "ERROR" || !step.content) continue;
      const conversationId = parseCreatedSubAgentConversationId(step.content);
      if (!conversationId) continue;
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
      continue;
    }
    if (step.type === "USER_INPUT") {
      pendingToolCalls = [];
    }
  }
  return launches;
}

function parseCreatedSubAgentConversationId(content: string): string | undefined {
  const match = CREATED_SUBAGENT_PATTERN.exec(content);
  if (!match?.[1]) return undefined;
  try {
    const parsed: unknown = JSON.parse(match[1]);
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
  // AcpSubAgentTracker truncates `task` to 360 chars with a trailing ellipsis.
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
 * parent transcript. Prefers exact UUID matches, then metadata (role, type,
 * prompt prefix), breaking ties by launch timestamp proximity.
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
    const direct = launches.find((launch) => launch.conversationId.toLowerCase() === target);
    if (direct) return direct;
  }
  if (!card) {
    return launches.length === 1 ? launches[0] : undefined;
  }

  const cardRole = card.agentName ?? card.displayTitle;
  const scored = launches.map((launch) => {
    let score = 0;
    const roleMatch = Boolean(cardRole && (
      launch.role === cardRole
      || (isDistinctType(launch.typeName) && launch.typeName === cardRole)
    ));
    if (roleMatch) score += 4;
    if (card.agentRole && launch.typeName === card.agentRole) score += 2;
    if (promptMatchesCardTask(launch.prompt, card.task)) score += 6;
    const timeDistance = launch.createdAt !== undefined && card.createdAt !== undefined
      ? Math.abs(launch.createdAt - card.createdAt)
      : Number.POSITIVE_INFINITY;
    return { launch, score, timeDistance };
  });

  const bestScore = Math.max(...scored.map((item) => item.score));
  if (bestScore > 0) {
    const best = scored
      .filter((item) => item.score === bestScore)
      .sort((left, right) => left.timeDistance - right.timeDistance
        || left.launch.stepIndex - right.launch.stepIndex);
    return best[0]?.launch;
  }

  // Only fall back to timestamp proximity when a launch started near the card.
  const nearby = scored
    .filter((item) => item.timeDistance <= 60_000)
    .sort((left, right) => left.timeDistance - right.timeDistance
      || left.launch.stepIndex - right.launch.stepIndex);
  return nearby[0]?.launch;
}

function parseSystemMessage(content: string): { sender?: string; body?: string } {
  const envelope = SYSTEM_MESSAGE_ENVELOPE_PATTERN.exec(content)?.[1] ?? content;
  const sender = SYSTEM_MESSAGE_SENDER_PATTERN.exec(envelope)?.[1];
  const body = readTrimmedString(SYSTEM_MESSAGE_CONTENT_PATTERN.exec(envelope)?.[1]);
  return {
    ...(sender ? { sender } : {}),
    ...(body ? { body } : {}),
  };
}

function hasParentSender(
  steps: readonly AntigravityTranscriptStep[],
  parentIds: ReadonlySet<string>,
): boolean {
  for (const step of steps) {
    if (step.type !== "SYSTEM_MESSAGE" || !step.content) continue;
    const { sender } = parseSystemMessage(step.content);
    if (sender && parentIds.has(sender)) return true;
    break;
  }
  return false;
}

function stripGenericTimestamps(content: string): string {
  return content
    .replace(/^Created At:.*\r?\n(?:Completed At:.*\r?\n)?/u, "")
    .trim();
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

function completeToolActivity(
  entry: AppServerThreadActivityEntry,
  result: AntigravityTranscriptStep,
): AppServerThreadActivityEntry {
  const isError = result.status === "ERROR"
    || (typeof result.exit_code === "number" && result.exit_code !== 0);
  const status: AppServerThreadActivityStatus = isError ? "failed" : "completed";
  const outputParts = [
    result.error ? `Error: ${result.error}` : undefined,
    result.content ? stripGenericTimestamps(result.content) : undefined,
  ].filter((part): part is string => Boolean(part));
  const output = outputParts.join("\n\n");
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
          id: `agy-sa-user:${stepIndex}`,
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
      pendingTools = [];
      const { body } = step.content ? parseSystemMessage(step.content) : {};
      if (body) {
        const message: AppServerThreadMessageEntry = {
          type: "message",
          id: `agy-sa-system:${stepIndex}`,
          role: "user",
          text: body,
          turn: SUB_AGENT_TURN,
          ...(createdAt !== undefined ? { createdAt } : {}),
        };
        entries.push(message);
      }
      continue;
    }

    if (step.type === "PLANNER_RESPONSE") {
      pendingTools = [];
      const thinking = readTrimmedString(step.thinking);
      if (thinking) {
        const reasoning: AppServerThreadReasoningEntry = {
          type: "reasoning",
          id: `agy-sa-reasoning:${stepIndex}`,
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
          id: `agy-sa-assistant:${stepIndex}`,
          role: "assistant",
          text,
          turn: SUB_AGENT_TURN,
          ...(createdAt !== undefined ? { createdAt } : {}),
        };
        entries.push(message);
      }
      for (const [callIndex, call] of (step.tool_calls ?? []).entries()) {
        const activity = buildToolActivity({
          id: `agy-sa-tool:${stepIndex}:${callIndex}`,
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

async function readBoundedTranscriptText(
  canonicalBrainRoot: string,
  conversationId: string,
): Promise<string | undefined> {
  if (!SAFE_BRAIN_ID_PATTERN.test(conversationId)) return undefined;
  const conversationDir = path.join(canonicalBrainRoot, conversationId);
  const canonicalConversationDir = await realpath(conversationDir).catch(() => undefined);
  if (!canonicalConversationDir || !isInsideCanonicalRoot(canonicalConversationDir, canonicalBrainRoot)) {
    return undefined;
  }
  for (const filename of TRANSCRIPT_FILENAMES) {
    const candidate = path.join(canonicalConversationDir, ".system_generated", "logs", filename);
    const resolved = await realpath(candidate).catch(() => undefined);
    if (!resolved || !isInsideCanonicalRoot(resolved, canonicalConversationDir)) {
      continue;
    }
    const handle = await open(resolved, SAFE_READ_OPEN_FLAGS).catch(() => undefined);
    if (!handle) continue;
    try {
      const stats = await handle.stat();
      if (!stats.isFile() || stats.size === 0) continue;
      const readLength = Math.min(stats.size, MAX_TRANSCRIPT_BYTES);
      const buffer = Buffer.alloc(readLength);
      const offset = Math.max(0, stats.size - readLength);
      const { bytesRead } = await handle.read(buffer, 0, readLength, offset);
      const text = buffer.toString("utf8", 0, bytesRead);
      if (offset > 0) {
        // Drop the partial first line when reading the tail of a huge log.
        const newline = text.indexOf("\n");
        return newline >= 0 ? text.slice(newline + 1) : text;
      }
      return text;
    } finally {
      await handle.close();
    }
  }
  return undefined;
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
  let childConversationId: string | undefined;
  let verifiedByParentLaunch = false;

  for (const parentId of validParentIds) {
    const parentText = await readBoundedTranscriptText(canonicalBrainRoot, parentId);
    if (!parentText) continue;
    const launches = extractAntigravitySubAgentLaunches(parseAntigravityTranscriptJsonl(parentText));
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

  if (!childConversationId && UUID_PATTERN.test(params.subAgentId)) {
    childConversationId = params.subAgentId;
  }

  if (!childConversationId) {
    throw new Error("Antigravity has no saved conversation for this sub-agent.");
  }
  const normalizedChildId = childConversationId.toLowerCase();
  if (
    validParentIds.some((id) => id.toLowerCase() === normalizedChildId)
    || params.isRegisteredConversation?.(normalizedChildId)
  ) {
    throw new Error("This conversation is now a separate thread.");
  }

  const childText = await readBoundedTranscriptText(canonicalBrainRoot, childConversationId);
  if (!childText) {
    throw new Error("Antigravity has no saved conversation for this sub-agent.");
  }
  const childSteps = parseAntigravityTranscriptJsonl(childText);
  if (!verifiedByParentLaunch && !hasParentSender(childSteps, new Set(validParentIds))) {
    throw new Error("Antigravity has no saved conversation for this sub-agent.");
  }

  return buildReplay(
    antigravitySubAgentTranscriptEntries(childSteps, { running: params.running }),
    params.running ? "active" : "idle",
  );
}
