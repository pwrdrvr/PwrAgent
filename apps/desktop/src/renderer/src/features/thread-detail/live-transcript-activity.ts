import { canHaveCommandActions, firstReplayDetailId } from "../../lib/activity-detail-match";
import { liveSleepOutcomeWork } from "../../lib/live-sleep-outcome-work";
import { summarizeActivityLifecycle } from "@pwragent/shared/activity-lifecycle";
import { codexMcpAppResourceUri } from "@pwragent/shared/codex-mcp-app";
import { codexMcpOutputFiles } from "@pwragent/shared/mcp-output-files";
import { isThreadOutputFile, mergeOutputFiles } from "./thread-output-files";
import {
  buildSubAgentActivityDetail,
  isSubAgentActivityDetail,
  readCodexNativeSubAgentName,
  readSubAgentActivity,
  subAgentActivitySummaryParts,
  subAgentTargetLabel,
} from "@pwragent/shared/subagent-activity";
import { graphemePrefix } from "@pwragent/shared/text-graphemes";
import { buildTokenUsageActivityEntry } from "@pwragent/shared/thread-usage-display";
import {
  codexToolResultImageParts,
  isLegacyPwrSnapMediaUrl,
  isPwrSnapResourceUri,
  normalizeLiveFallbackDynamicToolImageUrl,
  pwrSnapToolImageParts,
  readLiveToolImageParts,
} from "@pwragent/shared/transcript-image-sources";
import { shortSubAgentThreadId } from "@pwragent/shared/subagent-kind";
export {
  buildTokenUsageActivityEntry,
  buildTurnUsageActivityEntryFromLine,
} from "@pwragent/shared/thread-usage-display";
import {
  classifyExplorationLabel,
  formatCommandLabel,
  formatExplorationSummary,
  formatSearchCommandActionLabel,
  formatWebSearchLabel,
  describeWebSearchAction,
  unwrapAutomaticTokenMiserCommand,
  unwrapCommandText,
} from "@pwragent/shared/command-action-labels";
import {
  type AppServerSource,
  type AppServerThreadActivityDetail,
  type AppServerThreadActivityEntry,
  type AppServerThreadCommandDetail,
  type AppServerThreadEntry,
  type AppServerThreadImagePart,
  type AppServerThreadSubAgentCallDetail,
  type AppServerThreadTurnMetadata,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  codexItemTimes,
  buildCodexImageGenerationDetail,
  buildCodexSleepDetail,
  cancelCodexSleepDetail,
} from "@pwragent/shared/codex-protocol-items";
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
} from "../../../../shared/tool-activity";

export const RENDERER_SEQUENCE_KEY = "__rendererSequence" as const;

export function readRendererSequence(entry: object | undefined): number | undefined {
  if (!entry) {
    return undefined;
  }
  const value = (entry as Record<string, unknown>)[RENDERER_SEQUENCE_KEY];
  return typeof value === "number" ? value : undefined;
}

export function withRendererSequence<T extends object>(entry: T, sequence: number): T {
  return { ...entry, [RENDERER_SEQUENCE_KEY]: sequence } as T;
}

export function getNotificationItem(
  params: Record<string, unknown>
): Record<string, unknown> | undefined {
  const item = readRecord(params.item);
  if (!item || (params.startedAtMs === undefined && params.completedAtMs === undefined)) return item;
  return { ...item, ...codexItemTimes(item, params) };
}

function readString(record: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = record?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readNumber(record: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readBoolean(record: Record<string, unknown> | undefined, key: string): boolean | undefined {
  const value = record?.[key];
  return typeof value === "boolean" ? value : undefined;
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== "")
    : [];
}

function normalizeTimestamp(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return value < 1_000_000_000_000 ? value * 1_000 : value;
}

function readToolArgument(item: Record<string, unknown>, key: string): string | undefined {
  const argumentsRecord =
    readRecord(item.arguments) ?? readRecord(item.input);
  return readString(argumentsRecord, key);
}

function readToolOutputText(item: Record<string, unknown>): string | undefined {
  const toolName = readString(item, "toolName") ?? readString(item, "tool_name");
  const data = readRecord(item.data);
  const output =
    readString(data, "output") ??
    readString(data, "text") ??
    readString(data, "result") ??
    readString(item, "text");
  return output && output !== toolName ? output : undefined;
}

function readToolResultImages(
  item: Record<string, unknown>,
  itemType: string,
  toolName: string,
): AppServerThreadImagePart[] {
  if (itemType === "commandexecution") {
    return readLiveToolImageParts(item.images);
  }
  if (itemType !== "dynamictoolcall" && itemType !== "mcptoolcall") {
    return [];
  }
  return codexToolResultImageParts(item, {
    toolName,
    normalizeDynamicImageUrl: normalizeLiveFallbackDynamicToolImageUrl,
  });
}

function summarizeDynamicToolResult(item: Record<string, unknown>): string | undefined {
  const contentItems = Array.isArray(item.contentItems)
    ? item.contentItems
    : Array.isArray(item.content_items)
      ? item.content_items
      : [];
  const text = contentItems
    .map(readRecord)
    .filter((contentItem) => readString(contentItem, "type") === "inputText")
    .map((contentItem) => readString(contentItem, "text"))
    .filter((value): value is string => Boolean(value))
    .join(" ");
  return summarizeToolOutput(text);
}

function buildLiveMcpToolCommandDetail(
  item: Record<string, unknown>,
  toolName: string,
  elapsedMs: number | undefined,
): AppServerThreadCommandDetail {
  const serverName =
    readString(item, "server") ??
    readString(item, "serverName") ??
    readString(item, "server_name");
  const identifier = formatToolIdentifier(serverName, toolName);
  const args = readRecord(item.arguments) ?? readRecord(item.input);
  const output = formatMcpToolOutput({
    error: item.error,
    result: item.result,
  });
  return {
    displayCommand: formatToolInvocation(identifier, args),
    rawCommand: identifier,
    source: "tool",
    ...(output ? { output } : {}),
    ...(typeof elapsedMs === "number" ? { durationMs: elapsedMs } : {}),
  };
}

/** Undefined when the call has neither arguments nor a result: there is nothing to expand. */
function buildLiveDynamicToolCommandDetail(
  item: Record<string, unknown>,
  toolName: string,
  elapsedMs: number | undefined,
): AppServerThreadCommandDetail | undefined {
  const namespace =
    readString(item, "namespace") ??
    readString(item, "toolNamespace") ??
    readString(item, "tool_namespace");
  const identifier = formatToolIdentifier(namespace, toolName);
  const args = readRecord(item.arguments) ?? readRecord(item.input);
  const output = formatDynamicToolOutput(item.contentItems ?? item.content_items);
  if (!output && (!args || Object.keys(args).length === 0)) {
    return undefined;
  }
  return {
    displayCommand: formatToolInvocation(identifier, args),
    rawCommand: identifier,
    source: "tool",
    ...(output ? { output } : {}),
    ...(typeof elapsedMs === "number" ? { durationMs: elapsedMs } : {}),
  };
}

function readCommandOutputText(item: Record<string, unknown>): string | undefined {
  const data = readRecord(item.data);
  return (
    readString(item, "aggregatedOutput") ??
    readString(item, "aggregated_output") ??
    readString(item, "output") ??
    readString(data, "aggregatedOutput") ??
    readString(data, "aggregated_output") ??
    readString(data, "output")
  );
}

function readExitCode(item: Record<string, unknown>): number | undefined {
  const data = readRecord(item.data);
  return readNumber(item, "exitCode") ?? readNumber(item, "exit_code") ??
    readNumber(data, "exitCode") ?? readNumber(data, "exit_code");
}

function readElapsedMs(item: Record<string, unknown>): number | undefined {
  const data = readRecord(item.data);
  const direct =
    readNumber(item, "durationMs") ??
    readNumber(item, "elapsedMs") ??
    readNumber(data, "durationMs") ??
    readNumber(data, "elapsedMs");
  if (typeof direct === "number") {
    return direct;
  }

  const startedAt = readNumber(item, "startedAtMs") ?? normalizeTimestamp(item.startedAt);
  const completedAt = readNumber(item, "completedAtMs") ?? normalizeTimestamp(item.completedAt);
  return typeof startedAt === "number" &&
    typeof completedAt === "number" &&
    completedAt >= startedAt
    ? completedAt - startedAt
    : undefined;
}

function formatElapsedMs(elapsedMs: number): string {
  if (elapsedMs < 1_000) {
    return `${elapsedMs}ms`;
  }
  const seconds = elapsedMs / 1_000;
  return seconds >= 10 ? `${seconds.toFixed(0)}s` : `${seconds.toFixed(1)}s`;
}

function buildLiveCommandDetail(
  item: Record<string, unknown>,
  command: string | undefined,
  elapsedMs: number | undefined
): AppServerThreadCommandDetail | undefined {
  if (!command) {
    return undefined;
  }
  const source = readString(item, "commandSource");
  const tokenMiserOriginal = unwrapAutomaticTokenMiserCommand(command);
  const cleanedCommand = tokenMiserOriginal !== undefined ? tokenMiserOriginal : command;
  const displayCommand = source === "tool"
    ? (tokenMiserOriginal !== undefined ? tokenMiserOriginal.trim() : command)
    : unwrapCommandText(cleanedCommand).trim();
  if (!displayCommand) {
    return undefined;
  }

  const output = readCommandOutputText(item);
  const toolName = source === "tool" ? readString(item, "commandToolName") : undefined;
  const exitCode = readExitCode(item);
  const cwd = readString(item, "cwd") ??
    readString(item, "workingDirectory") ??
    readString(item, "working_directory");
  return {
    displayCommand,
    ...(source === "tool"
      ? { source: "tool" as const, ...(toolName ? { rawCommand: toolName } : {}) }
      : { rawCommand: cleanedCommand.trim() }),
    ...(cwd ? { cwd } : {}),
    ...(output ? { output } : {}),
    ...(typeof exitCode === "number" ? { exitCode } : {}),
    ...(typeof elapsedMs === "number" ? { durationMs: elapsedMs } : {}),
  };
}

export function buildTaskMonitorUsageActivityEntry(params: {
  id: string;
  item: Record<string, unknown>;
  turn?: AppServerThreadTurnMetadata;
}): AppServerThreadActivityEntry | undefined {
  const data = readRecord(params.item.data);
  const monitorUsage =
    readRecord(data?.monitorUsage) ??
    readRecord(params.item.monitorUsage);
  if (!monitorUsage) {
    return undefined;
  }

  const tokenUsage = readRecord(monitorUsage.tokenUsage);
  if (!tokenUsage) {
    return undefined;
  }

  const phase = readString(monitorUsage, "phase");
  const model = readString(monitorUsage, "model");
  return buildTokenUsageActivityEntry({
    id: params.id,
    model,
    summaryPrefix: phase === "completion" ? "Monitor usage" : "Monitor usage so far",
    tokenUsage: { total: tokenUsage },
    turn: params.turn,
  });
}

function readCommandActionLabel(item: Record<string, unknown>): string | undefined {
  const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
  for (const action of actions) {
    const record = readRecord(action);
    if (!record) {
      continue;
    }

    const actionType = readString(record, "type");
    const actionPath = readString(record, "path");
    const actionQuery = readString(record, "query");
    const fallbackName = readString(record, "name");
    const normalizedLabel = readString(record, "label");
    if (normalizedLabel && (actionType === "read" || actionType === "listFiles")) {
      return normalizedLabel;
    }
    if (actionType === "read") {
      if (actionPath) {
        return `Read ${actionPath.split(/[\\/]/u).filter(Boolean).at(-1) ?? actionPath}`;
      }
      if (fallbackName) {
        return /^(?:read|fetched)\b/i.test(fallbackName)
          ? fallbackName
          : `Read ${fallbackName}`;
      }
    }
    if (actionType === "listFiles") {
      return "Listed files";
    }
    if (actionType === "search") {
      return formatSearchCommandActionLabel({
        path: actionPath,
        query: actionQuery,
      });
    }
    if (fallbackName) {
      const unwrappedFallback = unwrapAutomaticTokenMiserCommand(fallbackName);
      if (unwrappedFallback !== undefined) {
        return formatCommandLabel(unwrappedFallback);
      }
      return fallbackName;
    }
  }

  return undefined;
}

function readCommandActivityKind(
  item: Record<string, unknown>
): AppServerThreadActivityDetail["kind"] {
  const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
  for (const action of actions) {
    const record = readRecord(action);
    if (!record) {
      continue;
    }
    const actionType = readString(record, "type");
    if (actionType === "read" || actionType === "search" || actionType === "listFiles") {
      return "read";
    }
  }

  return "command";
}

function readItemSources(item: Record<string, unknown>): AppServerSource[] {
  const data = readRecord(item.data);
  const rawSources = Array.isArray(item.sources)
    ? item.sources
    : Array.isArray(data?.sources)
      ? data.sources
      : [];

  return rawSources.flatMap((source): AppServerSource[] => {
    const record = readRecord(source);
    if (!record) {
      return [];
    }
    const title = readString(record, "title");
    const url = readString(record, "url");
    if (!title && !url) {
      return [];
    }
    return [{ title, url }];
  });
}

function normalizeItemStatus(value: unknown): AppServerThreadActivityDetail["status"] {
  if (value === "inProgress") {
    return "in_progress";
  }
  return value === "completed" ||
    value === "failed" ||
    value === "cancelled" ||
    value === "in_progress"
    ? value
    : "in_progress";
}

function summarizeToolOutput(text: string | undefined): string | undefined {
  const normalized = text
    ?.replace(/[#*_`>[\]()]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) {
    return undefined;
  }
  return normalized.length > 180 ? `${normalized.slice(0, 177)}...` : normalized;
}

function formatLiveToolName(
  toolName: string,
  status: AppServerThreadActivityDetail["status"]
): string {
  if (toolName === "search_web") {
    return formatWebSearchLabel(status === "in_progress");
  }
  if (toolName === "search_x") {
    return status === "in_progress" ? "Searching X" : "Searched X";
  }
  if (toolName === "shell_command") {
    return "Ran command";
  }
  return toolName.replace(/_/g, " ");
}

function formatMcpToolName(
  serverName: string | undefined,
  toolName: string,
  status: AppServerThreadActivityDetail["status"]
): string {
  const action = status === "in_progress" ? "Using MCP" : "Used MCP";
  return `${action} ${serverName ? `${serverName}/` : ""}${toolName}`;
}

function buildLiveToolLabel(
  item: Record<string, unknown>,
  itemType: string,
  status: AppServerThreadActivityDetail["status"],
  toolName: string
): string {
  const title = readToolArgument(item, "title");
  if ((itemType === "mcptoolcall" || itemType === "dynamictoolcall") && title) {
    return formatToolActivityTitle(title);
  }

  if (itemType === "collabagenttoolcall") {
    return formatCollabAgentToolLabel({
      agents: collabAgentDetails(item, readStringArray(item.receiverThreadIds)),
      receiverThreadIds: readStringArray(item.receiverThreadIds),
      status,
      tool: toolName,
    });
  }

  if (itemType === "commandexecution") {
    const command = readString(item, "command");
    return (
      readCommandActionLabel(item) ??
      (command ? formatCommandLabel(command) : undefined) ??
      formatLiveToolName(toolName, status)
    );
  }

  if (itemType === "functioncall" && toolName === "exec_command") {
    const command =
      readToolArgument(item, "cmd") ??
      readToolArgument(item, "command") ??
      readToolArgument(item, "displayCommand");
    return command ? formatCommandLabel(command) : formatLiveToolName(toolName, status);
  }

  if (itemType === "mcptoolcall") {
    const serverName =
      readString(item, "server") ??
      readString(item, "serverName") ??
      readString(item, "server_name");
    return formatMcpToolName(serverName, toolName, status);
  }

  return formatLiveToolName(toolName, status);
}

function formatCollabAgentToolLabel(params: {
  agents: Array<{ name?: string; threadId: string }>;
  tool: string;
  receiverThreadIds: string[];
  status: AppServerThreadActivityDetail["status"];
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

function buildCollabAgentCommandDetail(
  item: Record<string, unknown>,
  toolName: string,
  receiverThreadIds: string[]
): AppServerThreadCommandDetail {
  const prompt = readString(item, "prompt");
  const model = readString(item, "model");
  const reasoningEffort =
    readString(item, "reasoningEffort") ?? readString(item, "reasoning_effort");
  const fastMode = readBoolean(item, "fastMode") ?? readBoolean(item, "fast_mode");
  const stateSummary = formatCollabAgentStates(readRecord(item.agentsStates));
  const output = [
    receiverThreadIds.length > 0 ? `Agents: ${receiverThreadIds.join(", ")}` : undefined,
    model ? `Model: ${model}` : undefined,
    reasoningEffort ? `Reasoning effort: ${reasoningEffort}` : undefined,
    fastMode !== undefined ? `Fast mode: ${fastMode ? "on" : "off"}` : undefined,
    prompt ? `Prompt: ${truncateActivityText(prompt, 1_000)}` : undefined,
    stateSummary ? `Agent states:\n${stateSummary}` : undefined,
  ].filter((entry): entry is string => Boolean(entry)).join("\n\n");

  return {
    displayCommand:
      receiverThreadIds.length > 0
        ? `${toolName} ${receiverThreadIds.map(shortAgentId).join(", ")}`
        : toolName,
    rawCommand: toolName,
    ...(output ? { output } : {}),
    subAgent: {
      backend: "codex",
      origin: "codex-native",
      operation: collabAgentOperation(toolName),
      agents: collabAgentDetails(item, receiverThreadIds),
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
  const states = readRecord(item.agentsStates) ?? readRecord(item.agents_states);
  const receiverThreads = Array.isArray(item.receiverThreads)
    ? item.receiverThreads
    : Array.isArray(item.receiver_threads)
      ? item.receiver_threads
      : [];
  return receiverThreadIds.map((threadId) => {
    const state = readRecord(states?.[threadId]);
    const receiver = receiverThreads
      .map(readRecord)
      .find(
        (value) =>
          (readString(value, "threadId") ??
            readString(value, "thread_id") ??
            readString(value, "id")) === threadId,
      );
    const receiverThread = readRecord(receiver?.thread) ?? receiver;
    const name = readCodexNativeSubAgentName(state, receiverThread);
    const status = readString(state, "status") ?? readString(state, "state");
    const message =
      readString(state, "message") ??
      readString(state, "output") ??
      readString(state, "summary");
    return {
      threadId,
      ...(name ? { name } : {}),
      ...(status ? { status } : {}),
      ...(message ? { message: truncateActivityText(message, 1_000) } : {}),
    };
  });
}

function formatCollabAgentStates(
  states: Record<string, unknown> | undefined
): string | undefined {
  if (!states) {
    return undefined;
  }
  const lines = Object.entries(states).flatMap(([agentId, value]) => {
    const record = readRecord(value);
    if (!record) {
      return [];
    }
    const status = readString(record, "status") ?? "unknown";
    const message = readString(record, "message");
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

export function truncateActivityText(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > maxLength ? `${graphemePrefix(normalized, maxLength - 3)}...` : normalized;
}

export function buildLiveToolDetails(
  item: Record<string, unknown>,
  retainedImages?: AppServerThreadImagePart[],
  notificationMethod?: "item/started" | "item/completed",
): AppServerThreadActivityDetail[] {
  const details = liveToolDetails(item, retainedImages, notificationMethod);
  if (item.startedAtMs === undefined && item.completedAtMs === undefined) return details;
  const times = codexItemTimes(item);
  for (const detail of details) Object.assign(detail, times);
  return details;
}

function liveToolDetails(
  item: Record<string, unknown>,
  retainedImages?: AppServerThreadImagePart[],
  notificationMethod?: "item/started" | "item/completed",
): AppServerThreadActivityDetail[] {
  const itemType = readString(item, "type")?.replace(/[-_\s]/g, "").toLowerCase();
  if (itemType === "autoapprovalreview") {
    const data = item.data as Record<string, unknown> | undefined;
    const guardianReview = readRecord(data?.guardianReview) as AppServerThreadActivityDetail["guardianReview"] | undefined;
    return [{
      id: readString(item, "id") ?? "auto-review",
      kind: "command",
      label: readString(item, "text") ?? "Auto review",
      markdown: data && readString(data, "detail"),
      ...(guardianReview ? { guardianReview } : {}),
      status: normalizeItemStatus(data?.status),
    }];
  }

  // A path-based worker report. Built by the same shared function as the
  // main-process replay, so this row and its replayed copy are identical and
  // merge by id when the turn is read back.
  if (itemType === "subagentactivity") {
    const report = readSubAgentActivity(item);
    return report ? [buildSubAgentActivityDetail(report)] : [];
  }

  if (itemType === "imagegeneration") {
    const detail = buildCodexImageGenerationDetail(item, { notificationMethod });
    if (retainedImages === undefined) {
      return [detail];
    }
    const { images: _sourceImages, ...rest } = detail;
    return [{
      ...rest,
      ...(retainedImages.length > 0 ? { images: retainedImages } : {}),
    }];
  }

  if (itemType === "sleep") {
    return [buildCodexSleepDetail(item, { notificationMethod })];
  }

  if (itemType === "commandexecution" && item.acpFileEdit === true) {
    return buildLiveFileEditDetails(item);
  }

  if (
    itemType !== "dynamictoolcall" &&
    itemType !== "commandexecution" &&
    itemType !== "functioncall" &&
    itemType !== "mcptoolcall" &&
    itemType !== "collabagenttoolcall" &&
    itemType !== "websearch" &&
    itemType !== "imageview"
  ) {
    return [];
  }

  const itemId =
    readString(item, "id") ??
    readString(item, "itemId") ??
    readString(item, "item_id") ??
    readString(item, "call_id") ??
    readString(item, "callId") ??
    "tool";
  const toolName =
    readString(item, "tool") ??
    readString(item, "toolName") ??
    readString(item, "tool_name") ??
    readString(item, "name") ??
    (itemType === "websearch" ? "search_web"
      : itemType === "imageview" ? `View image: ${readString(item, "path") ?? "unknown image"}` : "tool");
  // Codex's imageView and webSearch items carry no status; completion ends them.
  const status = notificationMethod === "item/completed"
    && (itemType === "imageview" || (itemType === "websearch" && item.status === undefined))
    ? "completed"
    : normalizeItemStatus(item.status);
  const title = readToolArgument(item, "title");
  // Native Codex puts a web search's query on the item itself. Read it
  // first, as the replay does, so both show the same query.
  const query =
    (itemType === "websearch" ? readString(item, "query") : undefined)
    ?? readToolArgument(item, "query")
    ?? readToolArgument(item, "q");
  const webAction = itemType === "websearch" ? describeWebSearchAction(item.action, query, status === "in_progress") : undefined;
  const subject = webAction?.subject ?? query;
  const preview =
    itemType === "mcptoolcall"
      ? undefined
      : itemType === "dynamictoolcall" && title
        ? undefined
      : itemType === "dynamictoolcall"
        ? summarizeDynamicToolResult(item)
      : summarizeToolOutput(readToolOutputText(item));
  const sourceImages = readToolResultImages(item, itemType, toolName);
  const pwrSnapLinks = itemType === "commandexecution"
    ? sourceImages.filter((image) => isPwrSnapResourceUri(image.url) || isLegacyPwrSnapMediaUrl(image.url))
    : pwrSnapToolImageParts(item);
  const replacedLinks = new Set(pwrSnapLinks.map((image) => image.url));
  const seenImages = new Set<string>();
  const images = (
    retainedImages === undefined
      ? sourceImages
      : pwrSnapLinks.length > 0
        && retainedImages.length === pwrSnapLinks.length
        && sourceImages.length > pwrSnapLinks.length
        ? [
            ...retainedImages,
            ...sourceImages.filter((image) => !replacedLinks.has(image.url)),
          ]
        : retainedImages
  ).filter((image) => {
    if (seenImages.has(image.url)) return false;
    seenImages.add(image.url);
    return true;
  });
  const elapsedMs = readElapsedMs(item);
  const executionCommand = item.command;
  const command =
    itemType === "commandexecution"
      ? typeof executionCommand === "string" && executionCommand.trim() ? executionCommand : undefined
      : itemType === "functioncall" && toolName === "exec_command"
        ? readToolArgument(item, "cmd") ??
          readToolArgument(item, "command") ??
          readToolArgument(item, "displayCommand")
        : undefined;
  const isExecFunctionCall = itemType === "functioncall" && toolName === "exec_command";
  const artifactRecord = itemType === "dynamictoolcall" ? readRecord(item.artifact) : undefined;
  const artifact =
    artifactRecord
    && typeof artifactRecord.url === "string"
    && typeof artifactRecord.change === "string"
      ? artifactRecord as AppServerThreadActivityDetail["artifact"]
      : undefined;
  const outputFiles = itemType === "mcptoolcall"
    ? codexMcpOutputFiles(item)
    : itemType === "dynamictoolcall" && Array.isArray(item.outputFiles)
      ? item.outputFiles.filter(isThreadOutputFile)
      : undefined;
  const artifactUrl = itemType === "dynamictoolcall" ? readString(item, "artifactUrl") : undefined;
  const usesDedicatedArtifactRow = Boolean(artifact && artifact.change !== "touched");
  const commandDetail =
    itemType === "commandexecution" || isExecFunctionCall
      ? buildLiveCommandDetail(item, command, elapsedMs)
      : itemType === "collabagenttoolcall"
        ? buildCollabAgentCommandDetail(item, toolName, readStringArray(item.receiverThreadIds))
        : itemType === "mcptoolcall"
          ? buildLiveMcpToolCommandDetail(item, toolName, elapsedMs)
          : itemType === "dynamictoolcall" && !usesDedicatedArtifactRow
            ? buildLiveDynamicToolCommandDetail(item, toolName, elapsedMs)
        : undefined;
  const mcpAppResourceUri = codexMcpAppResourceUri(item);
  const browserUse =
    itemType === "mcptoolcall"
      ? extractCodexBrowserUseDetail(item)
      : undefined;
  const commandUsesDedicatedRenderer =
    itemType === "commandexecution" || isExecFunctionCall;
  const details: AppServerThreadActivityDetail[] = [
    {
      id: itemId,
      kind:
        itemType === "commandexecution"
          ? readCommandActivityKind(item)
          : isExecFunctionCall
            ? "command"
          : itemType === "websearch" || toolName.startsWith("search_")
            ? "read"
            : artifact?.change === "read" || artifact?.change === "opened"
              ? "read"
              : artifact
                ? "write"
                : "command",
      label: [
        artifact
          ? toolName
          : browserUse
          ? formatCodexBrowserUseDetailLabel(browserUse, title)
          : webAction?.label ?? buildLiveToolLabel(item, itemType, status, toolName),
        elapsedMs !== undefined && !commandUsesDedicatedRenderer ? ` (${formatElapsedMs(elapsedMs)})` : "",
        subject ? `: ${subject}` : "",
        // A result one click away in the call's detail is not repeated in its label.
        preview && !commandUsesDedicatedRenderer && !usesDedicatedArtifactRow && !(itemType === "dynamictoolcall" && commandDetail)
          ? ` - ${preview}`
          : "",
      ].join(""),
      ...(itemType === "commandexecution" && typeof item.path === "string" ? { path: item.path } : {}),
      ...(artifactUrl ? { url: artifactUrl } : {}),
      ...(artifact ? { artifact } : {}),
      ...(outputFiles?.length ? { outputFiles } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(commandDetail ? { command: commandDetail } : {}),
      ...(mcpAppResourceUri ? { mcpAppResourceUri } : {}),
      ...(browserUse ? { browserUse } : {}),
      status,
    },
  ];

  for (const [index, source] of readItemSources(item).slice(0, 5).entries()) {
    const label = source.title || source.url;
    if (!label) {
      continue;
    }
    details.push({
      id: `${itemId}-source-${index + 1}`,
      kind: "read",
      label,
      url: source.url,
    });
  }

  return details;
}

export function buildMcpProgressDetail(
  params: Record<string, unknown>
): AppServerThreadActivityDetail | undefined {
  const itemId = readString(params, "itemId");
  const message = readString(params, "message");
  if (!itemId || !message) {
    return undefined;
  }

  return {
    id: itemId,
    kind: "command",
    label: `MCP ${message}`,
    status: "in_progress",
  };
}

function mergePreviewImages(
  current: AppServerThreadImagePart[] | undefined,
  incoming: AppServerThreadImagePart[] | undefined,
): AppServerThreadImagePart[] | undefined {
  if (!incoming?.length || incoming === current) return current;
  if (!current?.length) return incoming;
  const seen = new Set(current.map((image) => image.url));
  const added = incoming.filter((image) => {
    if (seen.has(image.url)) return false;
    seen.add(image.url);
    return true;
  });
  return added.length ? [...current, ...added] : current;
}

/** Keep the hydrated invocation when a late result adds files to the same call. */
export function mergeDetailOutputFiles(
  previous: AppServerThreadActivityDetail,
  detail: AppServerThreadActivityDetail,
): AppServerThreadActivityDetail {
  if (!detail.outputFiles?.length || detail.status !== "completed"
    || previous.status === "failed" || previous.status === "cancelled") return previous;
  const outputFiles = mergeOutputFiles(previous.outputFiles, detail.outputFiles);
  const images = mergePreviewImages(previous.images, detail.images);
  const command = previous.command && detail.command?.output !== undefined && previous.command.output !== detail.command.output
    ? { ...previous.command, output: detail.command.output }
    : previous.command ?? detail.command;
  const startedAtMs = previous.startedAtMs ?? detail.startedAtMs;
  const completedAtMs = detail.completedAtMs ?? previous.completedAtMs;
  if (outputFiles === previous.outputFiles && previous.status === detail.status
    && startedAtMs === previous.startedAtMs && completedAtMs === previous.completedAtMs
    && images === previous.images && command === previous.command) return previous;
  return { ...previous, startedAtMs, completedAtMs, status: detail.status, outputFiles,
    ...(command ? { command } : {}), ...(images ? { images } : {}) };
}

/** A reopened group can acknowledge many live calls together. Index and copy its details at most once. */
export function reconcileActivityOutputFiles(
  row: AppServerThreadActivityEntry,
  updates: AppServerThreadActivityDetail[],
  merged: Set<AppServerThreadActivityDetail>,
): AppServerThreadActivityEntry {
  const positions = new Map(row.details.map((detail, i) => [detail.id, i]));
  let details = row.details;
  for (const update of updates) {
    const exact = positions.get(update.id);
    const position = exact ?? positions.get(firstReplayDetailId(update));
    if (position === undefined) continue;
    const previous = details[position]!;
    if (exact === undefined && !canHaveCommandActions(previous)) continue;
    const revised = mergeDetailOutputFiles(previous, update);
    if (revised === previous) continue;
    if (details === row.details) details = details.slice();
    details[position] = revised;
    merged.add(update);
  }
  return details === row.details ? row : { ...row, details, ...summarizeActivityLifecycle(details) };
}

export function isTerminalActivityStatus(
  status: AppServerThreadActivityDetail["status"],
): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

/**
 * Settle an unfinished detail as cancelled at the end of its turn. A Codex
 * sleep that ends with its turn was cut short, so it no longer names the
 * duration it asked for.
 */
export function cancelUnfinishedActivityDetail(
  detail: AppServerThreadActivityDetail,
): AppServerThreadActivityDetail {
  return detail.sleep
    ? cancelCodexSleepDetail(detail)
    : { ...detail, status: "cancelled" };
}

export function summarizeActivityStatus(
  details: AppServerThreadActivityDetail[]
): AppServerThreadActivityEntry["status"] {
  return summarizeActivityLifecycle(details).status;
}

// Derive a short tool/command name from an activity detail label for the
// collapsed summary. Guards against Windows drive-letter paths: a label like
// "C:\\...\\powershell.exe ..." must not be split on ":" (which yields "C") —
// basename it instead.
function commandSummaryName(label: string): string | undefined {
  const trimmed = label.trim();
  if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    const base = trimmed.split(/[\\/]/).pop() ?? trimmed;
    return base.split(/\s+/)[0]?.trim() || undefined;
  }
  return trimmed.split(":")[0]?.split(" - ")[0]?.trim() || undefined;
}

// Counts read rows by what they did, as the replay summarizer does from the
// command actions: distinct files read, searches, listings, and anything
// else (a fetched page) as an item.
function summarizeExploration(
  details: AppServerThreadActivityDetail[],
): string | undefined {
  const files = new Set<string>();
  let searches = 0;
  let lists = 0;
  let items = 0;
  for (const detail of details) {
    const kind = classifyExplorationLabel(detail.label);
    if (kind === "file") {
      files.add(detail.path ?? stripElapsedSuffix(detail.label));
    } else if (kind === "search") {
      searches += 1;
    } else if (kind === "list") {
      lists += 1;
    } else {
      items += 1;
    }
  }
  return formatExplorationSummary({ files: files.size, searches, lists, items });
}

function stripElapsedSuffix(label: string): string {
  return label.replace(/\s+\([\d.]+m?s\)$/, "").trim();
}

export function formatFileEditActivitySummary(details: AppServerThreadActivityDetail[]): string {
  const count = new Set(details.map((detail) => detail.path)).size;
  const summary = formatChangedFileCount({ count, prefix: "Edited" });
  return details.length === count ? summary : `${summary} · ${details.length} edits`;
}

function isShellCommandDetail(detail: AppServerThreadActivityDetail): boolean {
  return (
    detail.kind === "command"
    && detail.command !== undefined
    && detail.command.source !== "tool"
    && detail.command.subAgent === undefined
    && detail.browserUse === undefined
    && detail.guardianReview === undefined
    && detail.imageGeneration === undefined
  );
}

export function summarizeLiveActivity(details: AppServerThreadActivityDetail[]): string {
  // Worker reports summarize in the replay's words, not as tool names, so the
  // header reads the same before and after the turn is read back.
  const subAgentActivityParts = subAgentActivitySummaryParts(details);
  const primaryDetails = details.filter(
    (detail) => !detail.id.includes("-source-") && !isSubAgentActivityDetail(detail),
  );
  const directDetail = primaryDetails.length === 1 ? primaryDetails[0] : undefined;
  if (details.length > 0 && details.every((detail) => detail.kind === "write" && detail.path)) {
    return directDetail?.label ?? formatFileEditActivitySummary(details);
  }
  const browserSummary = summarizeCodexBrowserUseDetails(primaryDetails);
  const isBrowserBatchDetail = (detail: AppServerThreadActivityDetail): boolean =>
    Boolean(
      detail.browserUse
      || (browserSummary && isCodexBrowserBatchAuxiliaryTool(detail.command?.rawCommand)),
    );
  if (
    browserSummary
    && subAgentActivityParts.length === 0
    && primaryDetails.every(isBrowserBatchDetail)
  ) {
    return browserSummary;
  }
  // A search tool's call is expandable, but it summarizes as exploration,
  // as it does once its sources arrive: its label already names the query.
  if (
    details.length === 1
    && subAgentActivityParts.length === 0
    && directDetail?.command
    && !directDetail.browserUse
    && !(directDetail.kind === "read" && /(?:^|[/.])search_\w+$/.test(directDetail.command.rawCommand ?? ""))
    && (
      directDetail.kind === "read"
      // A replayed displayCommand is already cut to 72 characters, so a label
      // made without its leading cd must be compared with the whole command.
      || directDetail.label.trim().toLowerCase()
        !== formatCommandLabel(
          directDetail.command.source === "tool"
            ? directDetail.command.displayCommand
            : directDetail.command.rawCommand ?? directDetail.command.displayCommand,
        ).toLowerCase()
    )
  ) {
    return directDetail.label;
  }
  const exploration = summarizeExploration(
    primaryDetails.filter((detail) => detail.kind === "read" && !detail.browserUse),
  );
  const shellCommands: AppServerThreadActivityDetail[] = [];
  const writeDetails: AppServerThreadActivityDetail[] = [];
  const toolDetails: AppServerThreadActivityDetail[] = [];
  let spawnedAgents = 0;
  let waitedAgents = 0;
  for (const detail of primaryDetails) {
    if (detail.kind === "read" || isBrowserBatchDetail(detail)) {
      continue;
    }
    if (detail.kind === "write") {
      writeDetails.push(detail);
      continue;
    }
    if (isShellCommandDetail(detail)) {
      shellCommands.push(detail);
      continue;
    }
    const collab = detail.command?.subAgent;
    if (collab?.origin === "codex-native" && detail.status !== "failed") {
      const targetCount = Math.max(collab.agents.length, 1);
      if (collab.operation === "spawn") {
        spawnedAgents += targetCount;
        continue;
      }
      if (collab.operation === "wait") {
        waitedAgents += targetCount;
        continue;
      }
    }
    toolDetails.push(detail);
  }

  const parts: string[] = [];
  const hasMultipleCategories =
    Number(Boolean(exploration))
    + Number(shellCommands.length > 0)
    + Number(writeDetails.length > 0)
    + Number(toolDetails.length > 0)
    + Number(Boolean(browserSummary))
    + Number(spawnedAgents > 0)
    + Number(waitedAgents > 0)
    + Number(subAgentActivityParts.length > 0) > 1;

  if (exploration) {
    parts.push(exploration);
  }
  if (shellCommands.length === 1 && !hasMultipleCategories) {
    parts.push(commandSummaryName(shellCommands[0]!.label) ?? "Ran 1 command");
  } else if (shellCommands.length > 0) {
    parts.push(`Ran ${shellCommands.length} command${shellCommands.length === 1 ? "" : "s"}`);
  }
  if (writeDetails.length > 0) {
    const paths = new Set(writeDetails.map((detail) => detail.path).filter(Boolean));
    let additions = 0;
    let removals = 0;
    for (const detail of writeDetails) {
      additions += detail.fileDiff?.additions ?? 0;
      removals += detail.fileDiff?.removals ?? 0;
    }
    parts.push(formatChangedFileSummary({
      count: paths.size > 0 ? paths.size : writeDetails.length,
      prefix: "Edited",
      additions,
      removals,
    }));
  }
  if (toolDetails.length === 1 && !hasMultipleCategories) {
    parts.push(commandSummaryName(toolDetails[0]!.label) ?? "Used 1 tool");
  } else if (toolDetails.length > 0) {
    parts.push(`Used ${toolDetails.length} tool${toolDetails.length === 1 ? "" : "s"}`);
  }
  if (browserSummary) {
    parts.push(browserSummary);
  }
  if (spawnedAgents > 0) {
    parts.push(`Spawned ${spawnedAgents} agent${spawnedAgents === 1 ? "" : "s"}`);
  }
  if (waitedAgents > 0) {
    parts.push(`Waited on ${waitedAgents} agent${waitedAgents === 1 ? "" : "s"}`);
  }
  parts.push(...subAgentActivityParts);

  return parts.join(" · ") || "Activity";
}

/**
 * Merges a trailing live tool bucket's details into an immediately preceding
 * replay tool activity without duplicating Codex `commandActions` items whose
 * replay details carry `${itemId}-1` while live details carry bare `${itemId}`.
 */
export function mergeCoalescedActivityDetails(
  replayDetails: AppServerThreadActivityDetail[],
  liveDetails: AppServerThreadActivityDetail[],
): AppServerThreadActivityDetail[] {
  const replayById = new Map(replayDetails.map((detail) => [detail.id, detail]));
  const actionUpdatesByPrefix = new Map<string, AppServerThreadActivityDetail>();
  const filteredLive: AppServerThreadActivityDetail[] = [];

  for (const detail of liveDetails) {
    const expanded = !replayById.has(detail.id) && replayById.get(firstReplayDetailId(detail));
    if (expanded && canHaveCommandActions(expanded)) {
      actionUpdatesByPrefix.set(`${detail.id}-`, detail);
      continue;
    }
    filteredLive.push(detail);
  }

  const baseDetails = actionUpdatesByPrefix.size === 0
    ? replayDetails
    : replayDetails.map((detail) => {
        const match = detail.id.match(/^(.+-)\d+$/);
        const incoming = match && canHaveCommandActions(detail) ? actionUpdatesByPrefix.get(match[1]!) : undefined;
        if (!incoming) {
          return detail;
        }
        const status =
          incoming.status && (incoming.status !== "in_progress" || detail.status === "in_progress")
            ? incoming.status
            : detail.status;
        const command =
          detail.command && incoming.command
            ? mergeCommandDetail(detail.command, incoming.command)
            : detail.command;
        const outputFiles = mergeOutputFiles(detail.outputFiles, incoming.outputFiles);
        const images = mergePreviewImages(detail.images, incoming.images);
        const startedAtMs = detail.startedAtMs ?? incoming.startedAtMs;
        const completedAtMs = incoming.completedAtMs ?? detail.completedAtMs;
        if (
          startedAtMs === detail.startedAtMs
          && completedAtMs === detail.completedAtMs
          && status === detail.status
          && command === detail.command
          && outputFiles === detail.outputFiles
          && images === detail.images
        ) {
          return detail;
        }
        return {
          ...detail,
          startedAtMs,
          completedAtMs,
          ...(status ? { status } : {}),
          ...(command ? { command } : {}),
          ...(outputFiles?.length ? { outputFiles } : {}),
          ...(images?.length ? { images } : {}),
        };
      });

  return filteredLive.length === 0
    ? baseDetails
    : mergeActivityDetails(baseDetails, filteredLive);
}

export function hasTranscriptFileDiff(detail: AppServerThreadActivityDetail): boolean {
  const diff = detail.fileDiff;
  return Boolean(diff?.diff || diff?.diffRef || diff?.diffRefs?.length || diff?.omittedReason);
}

function buildLiveFileEditDetails(item: Record<string, unknown>): AppServerThreadActivityDetail[] {
  const id = readString(item, "id");
  const label = readString(item, "title");
  const path = readString(item, "path");
  if (!id || !label || !path) return [];
  const fileDiff = item.fileDiff as AppServerThreadActivityDetail["fileDiff"];
  const status = normalizeItemStatus(item.status);
  const output = status === "failed"
    ? readString(item.data as Record<string, unknown> | undefined, "output")
    : undefined;
  return [{
    id,
    kind: "write",
    label,
    path,
    status,
    ...(fileDiff ? { fileDiff } : {}),
    ...(output ? { command: { displayCommand: label, source: "tool", output } } : {}),
  }];
}

export function mergeCommandDetail(
  existing: AppServerThreadCommandDetail | undefined,
  next: AppServerThreadCommandDetail | undefined
): AppServerThreadCommandDetail | undefined {
  const incomingDisplayCommand = next?.displayCommand;
  const displayCommand =
    incomingDisplayCommand &&
    (!isGenericCommandLabel(incomingDisplayCommand) || !existing?.displayCommand)
      ? incomingDisplayCommand
      : existing?.displayCommand ?? incomingDisplayCommand;
  if (!displayCommand) {
    return undefined;
  }
  const source =
    next?.source === "tool"
      ? "tool"
      : next?.rawCommand && existing?.source === "tool"
        ? "shell"
        : next?.source ?? existing?.source;

  return {
    displayCommand,
    ...(source ? { source } : {}),
    ...(existing?.rawCommand || next?.rawCommand
      ? { rawCommand: next?.rawCommand ?? existing?.rawCommand }
      : {}),
    ...(existing?.cwd || next?.cwd ? { cwd: next?.cwd ?? existing?.cwd } : {}),
    ...(existing?.output || next?.output
      ? { output: next?.output ?? existing?.output }
      : {}),
    ...(typeof (next?.exitCode ?? existing?.exitCode) === "number"
      ? { exitCode: next?.exitCode ?? existing?.exitCode }
      : {}),
    ...(typeof (next?.durationMs ?? existing?.durationMs) === "number"
      ? { durationMs: next?.durationMs ?? existing?.durationMs }
      : {}),
    ...(existing?.subAgent || next?.subAgent
      ? { subAgent: mergeSubAgentCallDetail(existing?.subAgent, next?.subAgent) }
      : {}),
  };
}

function mergeSubAgentCallDetail(
  existing: AppServerThreadSubAgentCallDetail | undefined,
  next: AppServerThreadSubAgentCallDetail | undefined,
): AppServerThreadSubAgentCallDetail | undefined {
  if (!next) {
    return existing;
  }
  if (!existing) {
    return next;
  }
  return {
    ...existing,
    ...next,
    agents: next.agents.map((agent) => {
      const previous = existing.agents.find((candidate) => candidate.threadId === agent.threadId);
      return { ...previous, ...agent };
    }),
  };
}

function isGenericCommandLabel(value: string): boolean {
  return /^(?:ran command|tool|tool call|tool_call|tool call update|tool_call_update)$/i.test(
    value.trim(),
  );
}

function withLiveSleepOutcome(
  replayed: AppServerThreadActivityDetail,
  live: AppServerThreadActivityDetail,
): AppServerThreadActivityDetail {
  return {
    ...replayed,
    label: live.label,
    ...(live.status ? { status: live.status } : {}),
    sleep: live.sleep ?? {},
  };
}

function sleepOutcomeKey(entry: AppServerThreadActivityEntry, detail: AppServerThreadActivityDetail): string {
  return `${entry.turn?.id ?? ""}\u0000${detail.id}`;
}

/**
 * A history read cannot say how a sleep ended: its detail is marked
 * `replayed` and says only what was requested. Carries the end the renderer
 * saw live (Codex's item/completed, or the turn ending first) onto it, keyed
 * by turn and item so a reused item id in another turn never borrows it. A
 * history without a replayed sleep costs one pass; otherwise each row is read
 * at most three times.
 */
export function preserveLiveSleepOutcomes(
  replayEntries: AppServerThreadEntry[],
  liveEntries: readonly AppServerThreadEntry[],
): AppServerThreadEntry[] {
  let replayedKeys: Set<string> | undefined;
  for (const entry of replayEntries) {
    liveSleepOutcomeWork.rowReads += 1;
    if (entry.type !== "activity") continue;
    for (const detail of entry.details) {
      if (detail.sleep?.replayed) (replayedKeys ??= new Set()).add(sleepOutcomeKey(entry, detail));
    }
  }
  if (!replayedKeys) return replayEntries;
  const outcomes = new Map<string, AppServerThreadActivityDetail>();
  for (const entry of liveEntries) {
    liveSleepOutcomeWork.rowReads += 1;
    if (entry.type !== "activity") continue;
    for (const detail of entry.details) {
      if (!detail.sleep || detail.sleep.replayed || !isTerminalActivityStatus(detail.status)) continue;
      const key = sleepOutcomeKey(entry, detail);
      if (replayedKeys.has(key)) outcomes.set(key, detail);
    }
  }
  if (outcomes.size === 0) return replayEntries;
  return replayEntries.map((entry) => {
    liveSleepOutcomeWork.rowReads += 1;
    if (entry.type !== "activity") return entry;
    let changed = false;
    const details = entry.details.map((detail) => {
      const live = detail.sleep?.replayed ? outcomes.get(sleepOutcomeKey(entry, detail)) : undefined;
      if (!live) return detail;
      changed = true;
      return withLiveSleepOutcome(detail, live);
    });
    if (!changed) return entry;
    return {
      ...entry,
      ...summarizeActivityLifecycle(details),
      summary: details.length === 1 ? details[0]!.label : entry.summary,
      details,
    };
  });
}

export function mergeActivityDetails(
  current: AppServerThreadActivityDetail[],
  next: AppServerThreadActivityDetail[],
  options?: { allowStatusRegression?: boolean },
): AppServerThreadActivityDetail[] {
  const merged = [...current];
  // Index existing details once when merging batches so multi-file patch updates
  // run in O(|current| + |next|) instead of O(|current| * |next|).
  const indexById =
    next.length > 1 && merged.length > 0
      ? new Map<string, number>(merged.map((entry, index) => [entry.id, index]))
      : undefined;
  for (const detail of next) {
    const existingIndex = indexById
      ? (indexById.get(detail.id) ?? -1)
      : merged.findIndex((entry) => entry.id === detail.id);
    if (existingIndex >= 0) {
      const existing = merged[existingIndex];
      // The path can arrive after a generic tool start. The edit now owns the
      // detail, including its label and any failure output.
      if (detail.kind === "write" && detail.path && existing?.kind !== "write") {
        merged[existingIndex] = detail;
        continue;
      }
      // A completed artifact call without command output owns the row so
      // `item/started`'s generic tool command detail does not suppress the
      // structured artifact work-row renderer until replay.
      if (detail.artifact && !detail.command) {
        merged[existingIndex] = detail;
        continue;
      }
      if (detail.sleep && existing?.sleep) {
        // A replayed sleep says only what was requested; how the sleep ended,
        // as seen live, outranks it in either direction.
        if (detail.sleep.replayed && !existing.sleep.replayed && isTerminalActivityStatus(existing.status)) {
          continue;
        }
        if (!detail.sleep.replayed && existing.sleep.replayed) {
          // A start says nothing about how a replayed sleep ended.
          if (isTerminalActivityStatus(detail.status)) {
            merged[existingIndex] = withLiveSleepOutcome(existing, detail);
          }
          continue;
        }
        // A cancelled sleep is the renderer's own inference from a start seen
        // after its turn ended, which a forgotten key can repeat. It never
        // outranks the end Codex already reported.
        if (detail.status === "cancelled" && existing.status === "completed" && !existing.sleep.replayed) {
          continue;
        }
      }
      const existingTerminal = isTerminalActivityStatus(existing?.status);
      const incomingRegressesStatus =
        !options?.allowStatusRegression
        && existingTerminal
        && detail.status === "in_progress";
      const command = mergeCommandDetail(existing?.command, detail.command);
      const artifact = detail.artifact ?? existing?.artifact;
      const browserUse = detail.browserUse ?? existing?.browserUse;
      const guardianReview = detail.guardianReview ?? existing?.guardianReview;
      const imageGeneration = detail.imageGeneration ?? existing?.imageGeneration;
      const fileDiff = detail.fileDiff ?? existing?.fileDiff;
      const outputFiles = mergeOutputFiles(existing?.outputFiles, detail.outputFiles);
      const images = outputFiles?.length
        ? mergePreviewImages(existing?.images, detail.images)
        : detail.images ?? existing?.images;
      const label = incomingRegressesStatus
        ? (existing?.label && !isGenericActivityDetailLabel(existing.label)
            ? existing.label
            : preferSpecificActivityDetailLabel(existing?.label, detail.label))
        : preferSpecificActivityDetailLabel(existing?.label, detail.label);
      const kind = incomingRegressesStatus
        ? existing?.kind ?? detail.kind
        : isGenericActivityDetailLabel(detail.label) &&
            !isGenericActivityDetailLabel(existing?.label ?? "")
          ? existing?.kind ?? detail.kind
          : detail.kind;
      merged[existingIndex] = {
        ...existing,
        ...detail,
        kind,
        label,
        status: incomingRegressesStatus ? existing!.status : detail.status,
        ...(command ? { command } : {}),
        ...(artifact ? { artifact } : {}),
        ...(browserUse ? { browserUse } : {}),
        ...(guardianReview ? { guardianReview } : {}),
        ...(imageGeneration ? { imageGeneration } : {}),
        ...(fileDiff ? { fileDiff } : {}),
        ...(outputFiles ? { outputFiles } : {}),
        ...(images ? { images } : {}),
      };
    } else {
      if (indexById) {
        indexById.set(detail.id, merged.length);
      }
      merged.push(detail);
    }
  }
  return merged;
}

function preferSpecificActivityDetailLabel(
  existing: string | undefined,
  incoming: string
): string {
  if (
    existing &&
    !isGenericActivityDetailLabel(existing) &&
    isGenericActivityDetailLabel(incoming)
  ) {
    return existing;
  }
  return incoming || existing || "Activity";
}

function isGenericActivityDetailLabel(value: string): boolean {
  return /^(?:tool|tool call|tool_call|tool call update|tool_call_update)$/i.test(
    value.trim(),
  );
}

export function commandActionParentId(detail: AppServerThreadActivityDetail): string {
  const detailId = detail.id;
  if (!canHaveCommandActions(detail)) return detailId;
  const dashIndex = detailId.lastIndexOf("-");
  if (dashIndex <= 0 || dashIndex === detailId.length - 1) {
    return detailId;
  }
  for (let index = dashIndex + 1; index < detailId.length; index += 1) {
    const code = detailId.charCodeAt(index);
    if (code < 48 || code > 57) {
      return detailId;
    }
  }
  return detailId.slice(0, dashIndex);
}

export function activityDetailMatchesCommandItemId(
  detail: AppServerThreadActivityDetail,
  itemId: string,
): boolean {
  if (detail.id === itemId) {
    return true;
  }
  return (
    detail.command !== undefined
    && commandActionParentId(detail) === itemId
  );
}

export function appendCommandOutputDelta(
  entry: AppServerThreadActivityEntry,
  params: { delta: string; itemId: string }
): AppServerThreadActivityEntry {
  const details = entry.details.map((detail) => {
    if (!activityDetailMatchesCommandItemId(detail, params.itemId)) {
      return detail;
    }

    return {
      ...detail,
      command: {
        displayCommand: detail.command?.displayCommand ?? detail.label,
        ...detail.command,
        output: `${detail.command?.output ?? ""}${params.delta}`,
      },
    };
  });

  return {
    ...entry,
    summary: summarizeLiveActivity(details),
    status: summarizeActivityStatus(details),
    details,
  };
}

export function appendCommandOutputDeltas(
  entry: AppServerThreadActivityEntry,
  deltasByItemId: ReadonlyMap<string, string>
): AppServerThreadActivityEntry {
  if (deltasByItemId.size === 0) {
    return entry;
  }

  let changed = false;
  const details = entry.details.map((detail) => {
    const delta =
      deltasByItemId.get(detail.id)
      ?? (detail.command !== undefined
        ? deltasByItemId.get(commandActionParentId(detail))
        : undefined);
    if (!delta) {
      return detail;
    }

    changed = true;
    return {
      ...detail,
      command: {
        displayCommand: detail.command?.displayCommand ?? detail.label,
        ...detail.command,
        output: `${detail.command?.output ?? ""}${delta}`,
      },
    };
  });

  if (!changed) {
    return entry;
  }

  return {
    ...entry,
    details,
  };
}

export function buildLiveActivityEntry(params: {
  id: string;
  createdAt?: number;
  details: AppServerThreadActivityDetail[];
  rendererSequence?: number;
  turn?: AppServerThreadTurnMetadata;
}): AppServerThreadActivityEntry {
  return {
    type: "activity",
    id: params.id,
    createdAt: params.createdAt ?? Date.now(),
    summary: summarizeLiveActivity(params.details),
    ...summarizeActivityLifecycle(params.details),
    details: params.details,
    ...(params.turn ? { turn: params.turn } : {}),
    ...(typeof params.rendererSequence === "number"
      ? { [RENDERER_SEQUENCE_KEY]: params.rendererSequence }
      : {}),
  };
}

export function getBasename(path: string): string {
  const segments = path.split(/[\\/]/);
  return segments[segments.length - 1] || path;
}

export function formatChangedFileCount(params: {
  count: number;
  prefix: "Changed" | "Edited";
}): string {
  return `${params.prefix} ${params.count} file${params.count === 1 ? "" : "s"}`;
}

export function formatChangedFileSummary(params: {
  count: number;
  prefix: "Changed" | "Edited";
  additions: number;
  removals: number;
}): string {
  const parts = [formatChangedFileCount(params)];
  if (params.additions > 0 || params.removals > 0) {
    parts.push(
      `+${params.additions.toLocaleString()}, -${params.removals.toLocaleString()}`
    );
  }
  return parts.join(", ");
}

export function parseFileChangeOutput(
  delta: string,
  entryId: string
): AppServerThreadActivityDetail[] {
  const changes = new Map<string, Set<"add" | "delete" | "update">>();

  for (const line of delta.replace(/\r\n?/g, "\n").split("\n")) {
    const match = line.trim().match(/^([ADM])\s+(.+)$/);
    if (!match) {
      continue;
    }

    const kind =
      match[1] === "A" ? "add" : match[1] === "D" ? "delete" : "update";
    const path = match[2].trim();
    if (!path) {
      continue;
    }

    const existing = changes.get(path) ?? new Set<"add" | "delete" | "update">();
    existing.add(kind);
    changes.set(path, existing);
  }

  return [...changes.entries()].map(([path, kinds], index) => {
    const labelKind =
      kinds.has("add") && kinds.has("delete")
        ? "Recreated"
        : kinds.has("add")
          ? "Added"
          : kinds.has("delete")
            ? "Deleted"
            : "Modified";
    return {
      id: `${entryId}-${index + 1}`,
      kind: "write",
      label: `${labelKind} ${getBasename(path)}`,
      path,
    };
  });
}

export function buildFileChangeOutputEntry(params: {
  delta: string;
  id: string;
  createdAt?: number;
  rendererSequence?: number;
  turn?: AppServerThreadTurnMetadata;
}): AppServerThreadActivityEntry | undefined {
  const details = parseFileChangeOutput(params.delta, params.id);
  if (details.length === 0) {
    return undefined;
  }

  return {
    type: "activity",
    id: params.id,
    createdAt: params.createdAt ?? Date.now(),
    summary: formatChangedFileSummary({
      count: details.length,
      prefix: "Changed",
      additions: 0,
      removals: 0,
    }),
    details,
    ...(params.turn ? { turn: params.turn } : {}),
    ...(typeof params.rendererSequence === "number"
      ? { [RENDERER_SEQUENCE_KEY]: params.rendererSequence }
      : {}),
  };
}

function normalizePatchChangeKind(kind: unknown): "add" | "delete" | "update" {
  if (typeof kind === "string") {
    const lower = kind.trim().toLowerCase();
    if (lower === "add" || lower === "added" || lower === "create") return "add";
    if (lower === "delete" || lower === "deleted" || lower === "remove") return "delete";
    return "update";
  }
  const record = readRecord(kind);
  const typeValue = typeof record?.type === "string" ? record.type.trim().toLowerCase() : "";
  if (typeValue === "add" || typeValue === "create") return "add";
  if (typeValue === "delete" || typeValue === "remove") return "delete";
  return "update";
}

function countDiffChanges(diff: string): { additions: number; removals: number } {
  let additions = 0;
  let removals = 0;
  for (const line of diff.replace(/\r\n?/g, "\n").split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) {
      additions += 1;
    } else if (line.startsWith("-") && !line.startsWith("---")) {
      removals += 1;
    }
  }
  return { additions, removals };
}

export function buildFileChangePatchDetails(
  changes: Array<{ path?: string; kind?: unknown; diff?: string }>,
  entryId: string,
): AppServerThreadActivityDetail[] {
  const details: AppServerThreadActivityDetail[] = [];
  const indexById = new Map<string, number>();
  for (const change of changes) {
    const filePath = typeof change.path === "string" ? change.path.trim() : "";
    if (!filePath) {
      continue;
    }
    const normalizedPath = filePath.replace(/\\/g, "/");
    const detailId = `${entryId}-patch-${normalizedPath}`;
    const kind = normalizePatchChangeKind(change.kind);
    const labelKind =
      kind === "add" ? "Added" : kind === "delete" ? "Deleted" : "Modified";
    const diffText = typeof change.diff === "string" ? change.diff : "";
    const counts = diffText ? countDiffChanges(diffText) : { additions: 0, removals: 0 };
    const detail: AppServerThreadActivityDetail = {
      id: detailId,
      kind: "write",
      label: `${labelKind} ${getBasename(filePath)}`,
      path: filePath,
      ...(diffText
        ? {
            fileDiff: {
              kind,
              diff: diffText,
              additions: counts.additions,
              removals: counts.removals,
            },
          }
        : {}),
    };
    const existingIndex = indexById.get(detailId);
    if (existingIndex !== undefined) {
      details[existingIndex] = detail;
    } else {
      indexById.set(detailId, details.length);
      details.push(detail);
    }
  }
  return details;
}

export function buildFileChangePatchEntry(params: {
  changes: Array<{ path?: string; kind?: unknown; diff?: string }>;
  details?: AppServerThreadActivityDetail[];
  id: string;
  createdAt?: number;
  rendererSequence?: number;
  turn?: AppServerThreadTurnMetadata;
}): AppServerThreadActivityEntry | undefined {
  const details = params.details ?? buildFileChangePatchDetails(params.changes, params.id);
  if (details.length === 0) {
    return undefined;
  }
  let additions = 0;
  let removals = 0;
  for (const detail of details) {
    additions += detail.fileDiff?.additions ?? 0;
    removals += detail.fileDiff?.removals ?? 0;
  }
  return {
    type: "activity",
    id: params.id,
    createdAt: params.createdAt ?? Date.now(),
    summary: formatChangedFileSummary({
      count: details.length,
      prefix: "Changed",
      additions,
      removals,
    }),
    details,
    ...(params.turn ? { turn: params.turn } : {}),
    ...(typeof params.rendererSequence === "number"
      ? { [RENDERER_SEQUENCE_KEY]: params.rendererSequence }
      : {}),
  };
}
