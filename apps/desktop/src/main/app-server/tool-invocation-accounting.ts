import type {
  AppServerBackendKind,
  AppServerNotification,
  ThreadToolInvocationAlert,
  ThreadToolInvocationCategory,
  ThreadToolInvocationRecord,
  ThreadToolInvocationStatus,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopToolOutputAlertPolicy } from "@pwragent/shared/contracts/settings";
import {
  buildThreadToolIncidentPrompt,
  TOOL_OUTPUT_CAP_CHARS,
  TOOL_OUTPUT_TOKEN_CHAR_RATIO,
  TOOL_OUTPUT_WARNING_CHARS,
  toolOutputWarningChars,
} from "@pwragent/shared/contracts/tool-output-incidents";
import { unwrapAutomaticTokenMiserCommand } from "@pwragent/shared/command-action-labels";
import { DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT } from "@pwragent/shared/contracts/settings";
import { redactCommandText } from "../util/redact-command-text";
import { gatewayInvocationName } from "../mcp-connections/mcp-gateway-attribution";

/* Shared with the incident explorer so its meters are drawn against the same
   cap this detector reasons about. */
const OUTPUT_TOKEN_CHAR_RATIO = TOOL_OUTPUT_TOKEN_CHAR_RATIO;
const NOISY_POLL_LOOKBACK_MS = 5 * 60 * 1000;
const NOISY_POLL_MIN_INVOCATIONS = 5;
const NOISY_POLL_MIN_INTERVAL_MS = 15_000;
const NOISY_POLL_MAX_INTERVAL_MS = 75_000;
const FILE_READ_POLL_MIN_INTERVAL_MS = 2_000;
const DUPLICATE_EXACT_FILE_READ_THRESHOLD = 3;
const DUPLICATE_ANY_FILE_READ_THRESHOLD = 8;
const DUPLICATE_IMAGE_READ_THRESHOLD = 2;
export const OVERSIZED_IMAGE_READ_CHARS = 200_000;
const MAX_TRACKED_READ_THREADS = 256;
const MAX_TRACKED_PATHS_PER_THREAD = 128;
const LARGE_OUTPUT_WARNING_CHARS = TOOL_OUTPUT_WARNING_CHARS;
const LARGE_OUTPUT_CRITICAL_CHARS = TOOL_OUTPUT_CAP_CHARS;
const ACCOUNTED_TOOL_ITEM_TYPES = new Set([
  "commandExecution",
  "dynamicToolCall",
  "functionCall",
  "functionCallOutput",
  "imageView",
  "mcpToolCall",
  "sleep",
  "toolCall",
]);
const FILE_READ_TOOL_NAMES = new Set([
  "read",
  "read_file",
  "readfile",
  "view_file",
]);
const IMAGE_READ_TOOL_NAMES = new Set([
  "imageview",
  "read_image",
  "readimage",
  "view_image",
]);
const FILE_MUTATION_TOOL_NAMES = new Set([
  "apply_patch",
  "edit",
  "edit_file",
  "multi_replace_file_content",
  "notebookedit",
  "replace_file_content",
  "write",
  "write_file",
  "write_to_file",
]);
const IMAGE_FILE_EXTENSION_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|heic)$/i;

const SHORT_POLL_YIELD_THRESHOLD_MS = 5_000;
const CODE_MODE_POLLING_SCRIPT_MAX_CHARS = 4_096;
const MAX_INCIDENT_RETAINED_CASES = 64;
const MAX_INCIDENT_TRACKED_CASES = 4_096;
const terminalInteractionSequences = new WeakMap<object, number>();
let nextTerminalInteractionSequence = 1;

export type PollingObservationMetadata = {
  emptyPollOutput?: boolean;
  yieldTimeMs?: number;
};

export type PollingToolInvocationRecord =
  ThreadToolInvocationRecord & PollingObservationMetadata;

export type ToolInvocationOutputMetrics = {
  debugLines: number;
  errorLines: number;
  estimatedOutputTokens: number;
  infoLines: number;
  outputChars: number;
  outputLines: number;
  outputTruncated: boolean;
  warningLines: number;
};

export type NormalizedToolCommand = {
  category: ThreadToolInvocationCategory;
  normalizedCommand?: string;
};

const CODE_MODE_REVIEW_INPUT_MAX_CHARS = 800;

export type NoisyPollingDetection = {
  alert: ThreadToolInvocationAlert;
  cases: Record<string, { outputChars: number }>;
  invocationIds: string[];
  lookbackSince: number;
};

export type LargeToolOutputDetection = {
  alert: ThreadToolInvocationAlert;
  cases: Record<string, { outputChars: number }>;
  invocationIds: string[];
};

export type ReadBloatReason =
  | "duplicate-file-read"
  | "duplicate-image-read"
  | "oversized-image-read"
  | "repeat-file-read-polling";

export type ReadBloatDetection = {
  alert: ThreadToolInvocationAlert;
  cases: Record<string, { outputChars: number }>;
  invocation: ThreadToolInvocationRecord;
  invocationIds: string[];
  kind: ThreadToolInvocationAlert["kind"];
  noisyReason: ReadBloatReason;
  targetPath: string;
};

export function classifyDeterministicNoisyReason(params: {
  category: ThreadToolInvocationCategory;
  isImageRead?: boolean;
  largeOutputThresholdChars?: number;
  outputChars: number;
  outputState?: ThreadToolInvocationRecord["outputState"];
}): string | undefined {
  if (params.isImageRead && params.outputChars >= OVERSIZED_IMAGE_READ_CHARS) {
    return "oversized-image-read";
  }
  if (params.outputChars >= LARGE_OUTPUT_CRITICAL_CHARS) {
    return "large-output-critical";
  }
  const threshold = params.largeOutputThresholdChars ?? LARGE_OUTPUT_WARNING_CHARS;
  if (params.outputChars < threshold) {
    return undefined;
  }
  if (params.category === "file-io") return "broad-file-read";
  if (params.category === "search") return "broad-search";
  if (params.category === "build-test" || params.category === "package-manager") {
    return "verbose-build-test";
  }
  if (params.category === "mcp") return "broad-mcp-result";
  return params.outputState === "truncated"
    ? "large-truncated-output"
    : "large-output";
}

export type ToolOutputIncidentAggregate = {
  alert: ThreadToolInvocationAlert;
  cases: Record<string, {
    outputChars: number;
    severity: ThreadToolInvocationAlert["severity"];
  }>;
  /** Turn-scoped exact deduplication index (bounded separately from the 64-entry UI preview). */
  trackedCases?: Map<string, {
    outputChars: number;
    severity: ThreadToolInvocationAlert["severity"];
  }>;
};

export function mergeLargeToolOutputIncident(params: {
  current?: ToolOutputIncidentAggregate;
  detection: LargeToolOutputDetection | NoisyPollingDetection;
  minimumWarningInvocationCount?: number;
}): {
  aggregate: ToolOutputIncidentAggregate;
  shouldNotify: boolean;
} {
  const incoming = params.detection.alert;
  const previousCases = params.current?.cases ?? {};
  const previousCaseCount = params.current?.alert.invocationCount
    ?? Object.keys(previousCases).length;
  const trackedCases =
    params.current?.trackedCases ?? new Map(Object.entries(previousCases));
  const cases = { ...previousCases };
  const seenInCall = new Set<string>();
  let newCount = 0;
  let escalated = false;
  let totalOutputChars = params.current?.alert.totalOutputChars ?? 0;
  let worstInvocationId = params.current?.alert.worstInvocationId;
  let worstOutputChars = params.current?.alert.worstOutputChars ?? -1;
  for (const invocationId of params.detection.invocationIds) {
    if (seenInCall.has(invocationId)) continue;
    seenInCall.add(invocationId);
    const incidentCase = params.detection.cases[invocationId];
    const nextChars = incidentCase?.outputChars ?? 0;
    const existing = trackedCases.get(invocationId);
    if (!existing) {
      newCount += 1;
      totalOutputChars += nextChars;
      const entry = { outputChars: nextChars, severity: incoming.severity };
      trackedCases.set(invocationId, entry);
      cases[invocationId] = entry;
    } else {
      if (existing.severity === "warning" && incoming.severity === "critical") {
        escalated = true;
      }
      const nextSeverity =
        existing.severity === "critical" || incoming.severity === "critical"
          ? "critical" as const
          : "warning" as const;
      const charsChanged = nextChars !== existing.outputChars;
      const severityChanged = nextSeverity !== existing.severity;
      if (charsChanged) {
        totalOutputChars += nextChars - existing.outputChars;
      }
      if (charsChanged || severityChanged) {
        const entry = { outputChars: nextChars, severity: nextSeverity };
        trackedCases.set(invocationId, entry);
        cases[invocationId] = entry;
      }
    }
    if (worstInvocationId === undefined || nextChars > worstOutputChars) {
      worstInvocationId = invocationId;
      worstOutputChars = nextChars;
    }
  }
  while (trackedCases.size > MAX_INCIDENT_TRACKED_CASES) {
    trackedCases.delete(trackedCases.keys().next().value!);
  }
  const caseKeys = Object.keys(cases);
  if (caseKeys.length > MAX_INCIDENT_RETAINED_CASES) {
    const excess = caseKeys.length - MAX_INCIDENT_RETAINED_CASES;
    for (let index = 0; index < excess; index += 1) {
      delete cases[caseKeys[index]!];
    }
  }
  const retainedIds = Object.keys(cases);
  const severity =
    params.current?.alert.severity === "critical" || incoming.severity === "critical"
      ? "critical" as const
      : "warning" as const;
  const estimatedOutputTokens = Math.ceil(totalOutputChars / OUTPUT_TOKEN_CHAR_RATIO);
  const caseCount = previousCaseCount + newCount;
  const minimumWarningInvocationCount =
    params.minimumWarningInvocationCount ?? 1;
  const subject = incoming.kind === "noisy-polling"
    ? `repeated queued check${caseCount === 1 ? "" : "s"}`
    : `noisy tool-output case${caseCount === 1 ? "" : "s"}`;
  const effectiveWorstOutputChars = Math.max(0, worstOutputChars);
  const message = `${caseCount.toLocaleString()} ${subject} in this turn produced ${totalOutputChars.toLocaleString()} characters (~${estimatedOutputTokens.toLocaleString()} tokens). The worst case produced ${effectiveWorstOutputChars.toLocaleString()} characters.`;
  const alert: ThreadToolInvocationAlert = {
    ...(params.current?.alert ?? incoming),
    alertId: incoming.alertId,
    estimatedOutputTokens,
    firstObservedAt: Math.min(
      params.current?.alert.firstObservedAt ?? incoming.firstObservedAt,
      incoming.firstObservedAt,
    ),
    invocationCount: caseCount,
    invocationIds: retainedIds,
    lastObservedAt: Math.max(
      params.current?.alert.lastObservedAt ?? incoming.lastObservedAt,
      incoming.lastObservedAt,
    ),
    message,
    severity,
    suggestedPrompt: incoming.suggestedPrompt,
    totalOutputChars,
    updatedAt: incoming.updatedAt,
    ...(worstInvocationId !== undefined ? { worstInvocationId } : {}),
    worstOutputChars: effectiveWorstOutputChars,
  };
  return {
    aggregate: { alert, cases, trackedCases },
    shouldNotify:
      severity === "critical"
        ? newCount > 0 || escalated
        : caseCount >= minimumWarningInvocationCount
          && (
            previousCaseCount < minimumWarningInvocationCount
            || newCount > 0
          ),
  };
}

export function buildToolInvocationSteeringPrompt(params: {
  invocation: ThreadToolInvocationRecord;
  reason: string;
}): string {
  return buildThreadToolIncidentPrompt(params);
}

export function toolInvocationFromNotification(params: {
  includeSmallTools?: boolean;
  backend: AppServerBackendKind;
  largeOutputThresholdChars?: number;
  notification: AppServerNotification;
  now?: number;
}): ThreadToolInvocationRecord | undefined {
  const now = params.now ?? Date.now();
  if (
    params.notification.method !== "item/started" &&
    params.notification.method !== "item/completed" &&
    params.notification.method !== "item/commandExecution/outputDelta" &&
    params.notification.method !== "item/commandExecution/terminalInteraction"
  ) {
    return undefined;
  }

  if (params.notification.method === "item/commandExecution/terminalInteraction") {
    const notificationParams = params.notification.params as {
      itemId: string;
      processId?: string;
      stdin?: string;
      threadId: string;
      turnId?: string;
    };
    const isPollingRead =
      notificationParams.stdin === undefined
      || notificationParams.stdin.length === 0;
    if (!isPollingRead && !params.includeSmallTools) {
      return undefined;
    }
    let sequence = terminalInteractionSequences.get(params.notification);
    if (sequence === undefined) {
      sequence = nextTerminalInteractionSequence;
      nextTerminalInteractionSequence += 1;
      terminalInteractionSequences.set(params.notification, sequence);
    }
    const targetId = notificationParams.processId || notificationParams.itemId;
    const metrics = buildToolOutputMetrics("");
    return {
      ...emptyInvocationMetrics(metrics),
      backend: params.backend,
      category: isPollingRead ? "polling" : "shell",
      completedAt: now,
      invocationId: buildToolInvocationId({
        backend: params.backend,
        itemId: `${notificationParams.itemId}:stdin:${sequence}`,
        threadId: notificationParams.threadId,
        turnId: notificationParams.turnId,
      }),
      itemId: notificationParams.itemId,
      normalizedCommand: isPollingRead
        ? `poll session ${targetId}`
        : `write stdin session ${targetId}`,
      observedAt: now,
      outputTruncated: false,
      ...(notificationParams.processId
        ? { processId: notificationParams.processId }
        : {}),
      sessionId: targetId,
      status: "completed",
      threadId: notificationParams.threadId,
      toolName: "write_stdin",
      ...(notificationParams.turnId
        ? { turnId: notificationParams.turnId }
        : {}),
      updatedAt: now,
    };
  }

  if (params.notification.method === "item/commandExecution/outputDelta") {
    const notificationParams = params.notification.params as {
      delta: string;
      itemId: string;
      threadId: string;
      turnId?: string;
    };
    const metrics = buildToolOutputMetrics(notificationParams.delta);
    return {
      ...emptyInvocationMetrics(metrics),
      backend: params.backend,
      category: "shell",
      invocationId: buildToolInvocationId({
        backend: params.backend,
        itemId: notificationParams.itemId,
        threadId: notificationParams.threadId,
        turnId: notificationParams.turnId,
      }),
      itemId: notificationParams.itemId,
      observedAt: now,
      outputTruncated: metrics.outputTruncated,
      status: "in_progress",
      threadId: notificationParams.threadId,
      toolName: "commandExecution",
      ...(notificationParams.turnId
        ? { turnId: notificationParams.turnId }
        : {}),
      updatedAt: now,
    };
  }

  const notificationParams = params.notification.params as {
    item: Record<string, unknown>;
    threadId: string;
    turnId?: string;
  };
  const item = readRecord(notificationParams.item);
  if (!item) {
    return undefined;
  }
  const itemType = readString(item, "type");
  if (!itemType || !ACCOUNTED_TOOL_ITEM_TYPES.has(itemType)) {
    return undefined;
  }
  if (
    itemType !== "commandExecution"
    && params.notification.method === "item/started"
  ) {
    return undefined;
  }

  const itemId = readString(item, "id") ?? `tool:${now}`;
  const args = readToolArguments(item);
  const registeredToolName =
    itemType === "imageView"
      ? "view_image"
      : readString(item, "toolName") ??
        readString(item, "tool_name") ??
        readString(item, "tool") ??
        readString(item, "name") ??
        readString(item, "type") ??
        "commandExecution";
  const toolName = gatewayInvocationName(registeredToolName, args) ?? registeredToolName;
  const command =
    readString(item, "command") ??
    readString(args, "cmd") ??
    readString(args, "command");
  const output = readToolOutput(item);
  const metrics = buildToolOutputMetrics(output.text, {
    extraOutputChars: output.imageChars,
    outputTruncated: output.truncated,
  });
  const targetPath = extractTargetPath(item, args);
  const isImageRead = isImageReadItem({
    imageCount: output.imageCount,
    itemType,
    targetPath,
    toolName,
  });
  const normalized = normalizeToolInvocationCommand({
    args,
    command,
    isImageRead,
    itemType,
    outputText: output.text,
    ...(readString(item, "server") ? { server: readString(item, "server") } : {}),
    ...(targetPath ? { targetPath } : {}),
    toolName,
  });
  if (
    !params.includeSmallTools
    && itemType !== "commandExecution"
    && toolName !== "wait"
    && toolName !== "write_stdin"
    && normalized.category !== "polling"
    && !(isImageRead && metrics.outputChars >= OVERSIZED_IMAGE_READ_CHARS)
    && metrics.outputChars
      < (params.largeOutputThresholdChars ?? LARGE_OUTPUT_WARNING_CHARS)
  ) {
    // Function, dynamic, and MCP calls are a much broader stream than the
    // original command accounting surface. Persist only polling signals and
    // genuinely large results; otherwise enabling this detector would add one
    // sqlite commit for every ordinary local tool call.
    return undefined;
  }
  const processId =
    readString(item, "processId") ??
    readString(item, "process_id") ??
    readString(item, "pid") ??
    readString(readRecord(item.data), "processId") ??
    readString(readRecord(item.data), "process_id") ??
    readString(readRecord(item.data), "pid");
  const sessionId =
    readString(args, "session_id") ??
    readString(args, "sessionId") ??
    readString(args, "cell_id") ??
    readString(args, "cellId") ??
    readString(item, "sessionId") ??
    readString(item, "session_id") ??
    pollingTargetIdFromNormalizedCommand(normalized.normalizedCommand);
  const exitCode = readExitCode(item);
  const status = normalizeToolInvocationStatus({
    exitCode: exitCode.exitCode,
    method: params.notification.method,
    status: readString(item, "status"),
    success: readToolSuccess(item),
  });

  return {
    ...emptyInvocationMetrics(metrics),
    backend: params.backend,
    category: normalized.category,
    invocationId: buildToolInvocationId({
      backend: params.backend,
      itemId,
      threadId: notificationParams.threadId,
      turnId: notificationParams.turnId,
    }),
    itemId,
    observedAt: now,
    outputTruncated: metrics.outputTruncated,
    status,
    threadId: notificationParams.threadId,
    toolName,
    updatedAt: now,
    ...(status === "in_progress" ? { startedAt: now } : {}),
    ...(status === "completed" || status === "failed" || status === "cancelled"
      ? { completedAt: now }
      : {}),
    ...(notificationParams.turnId
      ? { turnId: notificationParams.turnId }
      : {}),
    ...(normalized.normalizedCommand
      ? { normalizedCommand: normalized.normalizedCommand }
      : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(processId ? { processId } : {}),
    ...exitCode,
  };
}

export function buildToolOutputMetrics(
  output: string | undefined,
  options?: { extraOutputChars?: number; outputTruncated?: boolean },
): ToolInvocationOutputMetrics {
  const text = output ?? "";
  const extraOutputChars = Math.max(0, Math.floor(options?.extraOutputChars ?? 0));
  const totalOutputChars = text.length + extraOutputChars;
  const lines = splitOutputLines(text);
  let debugLines = 0;
  let errorLines = 0;
  let infoLines = 0;
  let warningLines = 0;
  for (const line of lines) {
    if (/\[(?:warn|warning)\]|\bwarn(?:ing)?\b/i.test(line)) {
      warningLines += 1;
    }
    if (/\[error\]|\berror\b|\bfailed\b|\bfailure\b|\bexception\b/i.test(line)) {
      errorLines += 1;
    }
    if (/\[debug\]|\bdebug\b|\btrace\b/i.test(line)) {
      debugLines += 1;
    }
    if (/\[info\]|\binfo\b|\bnotice\b/i.test(line)) {
      infoLines += 1;
    }
  }

  return {
    debugLines,
    errorLines,
    estimatedOutputTokens: Math.ceil(totalOutputChars / OUTPUT_TOKEN_CHAR_RATIO),
    infoLines,
    outputChars: totalOutputChars,
    outputLines: lines.length,
    outputTruncated:
      Boolean(options?.outputTruncated) ||
      /\btruncated\b|additional lines omitted|output clipped/i.test(text),
    warningLines,
  };
}

/**
 * Fold one streamed `item/commandExecution/outputDelta` record into the
 * running accumulator for the same invocation.
 *
 * Codex emits fixed 8 KiB output deltas — a `find /` style command measured at
 * ~444 deltas/second — and each one used to become its own sqlite read+write
 * on the main process, inline in the event pipeline. Accumulating in memory
 * and writing once per flush window keeps the totals identical while turning
 * thousands of writes into a handful.
 *
 * The summing rules mirror `mergeThreadToolInvocationForUpsert` in
 * `overlay-store-sqlite.ts` for the in-progress case, so a coalesced record
 * merges onto the stored row exactly as the individual deltas would have.
 *
 * BOTH arguments must come from the `item/commandExecution/outputDelta` branch
 * of `toolInvocationFromNotification`, and `incoming` must be the newer of the
 * two. Only counters are combined; every other field is taken from `incoming`,
 * so passing a lifecycle record here would drop the other one's `exitCode`,
 * `completedAt`, `normalizedCommand`, and `sessionId`. Delta records carry
 * none of those, which is what makes the wholesale take safe.
 */
export function mergeStreamedToolInvocationDeltas(
  accumulated: ThreadToolInvocationRecord,
  incoming: ThreadToolInvocationRecord,
): ThreadToolInvocationRecord {
  const outputChars = accumulated.outputChars + incoming.outputChars;
  return {
    ...incoming,
    debugLines: accumulated.debugLines + incoming.debugLines,
    errorLines: accumulated.errorLines + incoming.errorLines,
    estimatedOutputTokens: Math.ceil(outputChars / OUTPUT_TOKEN_CHAR_RATIO),
    infoLines: accumulated.infoLines + incoming.infoLines,
    observedAt: Math.max(accumulated.observedAt, incoming.observedAt),
    outputChars,
    outputLines: accumulated.outputLines + incoming.outputLines,
    outputTruncated: accumulated.outputTruncated || incoming.outputTruncated,
    updatedAt: Math.max(accumulated.updatedAt, incoming.updatedAt),
    warningLines: accumulated.warningLines + incoming.warningLines,
  };
}

export function mergeToolInvocationLifecycleWithStreamedOutput(
  lifecycle: ThreadToolInvocationRecord,
  streamed: ThreadToolInvocationRecord | undefined,
): ThreadToolInvocationRecord {
  if (!streamed) {
    return lifecycle;
  }
  const outputChars = Math.max(lifecycle.outputChars, streamed.outputChars);
  return {
    ...lifecycle,
    debugLines: Math.max(lifecycle.debugLines, streamed.debugLines),
    errorLines: Math.max(lifecycle.errorLines, streamed.errorLines),
    estimatedOutputTokens: Math.ceil(outputChars / OUTPUT_TOKEN_CHAR_RATIO),
    infoLines: Math.max(lifecycle.infoLines, streamed.infoLines),
    observedAt: Math.max(lifecycle.observedAt, streamed.observedAt),
    outputChars,
    outputLines: Math.max(lifecycle.outputLines, streamed.outputLines),
    outputTruncated: lifecycle.outputTruncated || streamed.outputTruncated,
    startedAt: Math.min(
      lifecycle.startedAt ?? lifecycle.observedAt,
      streamed.startedAt ?? streamed.observedAt,
    ),
    updatedAt: Math.max(lifecycle.updatedAt, streamed.updatedAt),
    warningLines: Math.max(lifecycle.warningLines, streamed.warningLines),
  };
}

export function normalizeToolInvocationCommand(params: {
  args?: Record<string, unknown>;
  command?: string;
  isImageRead?: boolean;
  itemType?: string;
  outputText?: string;
  server?: string;
  targetPath?: string;
  toolName: string;
}): NormalizedToolCommand {
  const toolName = params.toolName.trim() || "unknown";
  /* MCP is declared by the protocol item, not inferred from the name. The
     name-substring fallback below filed Context7's `query-docs` under
     unknown while `list_mcp_resources` matched by luck. The server joins the
     stored identity so surfaces can split cost per MCP. */
  if (params.itemType === "mcpToolCall" || params.server) {
    return {
      category: "mcp",
      normalizedCommand: params.server
        ? `${params.server}/${toolName}`
        : toolName,
    };
  }
  if (params.itemType === "sleep" || toolName === "sleep") {
    return {
      category: "polling",
      normalizedCommand: "sleep",
    };
  }
  const lowerTool = toolName.toLowerCase();
  if (params.isImageRead || IMAGE_READ_TOOL_NAMES.has(lowerTool) || params.itemType === "imageView") {
    const targetPath = params.targetPath ?? extractTargetPath(undefined, params.args);
    return {
      category: "file-io",
      normalizedCommand: targetPath
        ? `view_image ${redactCommandText(targetPath)}`
        : "view_image",
    };
  }
  if (FILE_READ_TOOL_NAMES.has(lowerTool)) {
    const targetPath = params.targetPath ?? extractTargetPath(undefined, params.args);
    const rangeSuffix = formatReadRangeSuffix(params.args);
    return {
      category: "file-io",
      normalizedCommand: targetPath
        ? `read_file ${redactCommandText(targetPath)}${rangeSuffix}`
        : toolName,
    };
  }
  if (toolName === "write_stdin") {
    const sessionId = readString(params.args, "session_id") ??
      readString(params.args, "sessionId") ??
      extractSessionIdFromOutput(params.outputText);
    const chars = readString(params.args, "chars");
    const isPollingRead = chars === undefined || chars.length === 0;
    return {
      category: isPollingRead ? "polling" : "shell",
      normalizedCommand:
        isPollingRead
          ? `poll session ${sessionId ?? "unknown"}`
          : `write stdin session ${sessionId ?? "unknown"}`,
    };
  }

  if (toolName === "wait") {
    const cellId =
      readString(params.args, "cell_id")
      ?? readString(params.args, "cellId")
      ?? extractCellIdFromOutput(params.outputText);
    return {
      category: "polling",
      normalizedCommand: `wait cell ${cellId ?? "unknown"}`,
    };
  }

  if (toolName === "exec") {
    const script = readString(params.args, "input") ?? readString(params.args, "code");
    const nestedPolling = normalizeCodeModePollingCommand(script, params.outputText);
    if (nestedPolling) {
      return nestedPolling;
    }
    if (
      !script
      && (params.itemType === "functionCallOutput" || params.itemType === "functionCall")
      && isEmptyPollingOutput(params.outputText)
    ) {
      const sessionId = extractSessionIdFromOutput(params.outputText);
      if (sessionId) {
        return {
          category: "polling",
          normalizedCommand: `poll session ${sessionId}`,
        };
      }
      const cellId = extractCellIdFromOutput(params.outputText);
      if (cellId) {
        return {
          category: "polling",
          normalizedCommand: `wait cell ${cellId}`,
        };
      }
    }
  }

  if (
    toolName === "create_monitor_delegation" ||
    toolName === "spawn_agent" ||
    toolName === "handoff_task"
  ) {
    return {
      category: "sub-agent",
      normalizedCommand: toolName,
    };
  }

  const command = normalizeShellCommand(params.command ?? readString(params.args, "cmd"));
  if (!command) {
    return {
      category: categoryForToolName(toolName),
      normalizedCommand: toolName,
    };
  }

  return {
    category: categoryForCommand(command),
    normalizedCommand: command,
  };
}

/**
 * Code Mode exposes one outer `exec` item to the App Server even when the
 * script performs a nested `write_stdin` or deferred `wait`. Recognize only
 * the unambiguous read-only forms here. Ambiguous scripts stay `unknown` and
 * may be reviewed by the opt-in polling heuristic instead.
 */
export function normalizeCodeModePollingCommand(
  input: string | undefined,
  outputText?: string,
): NormalizedToolCommand | undefined {
  if (!input || input.length > CODE_MODE_POLLING_SCRIPT_MAX_CHARS) return undefined;
  const nestedToolNames = [...input.matchAll(/tools\.([A-Za-z0-9_]+)\s*\(/g)]
    .map((match) => match[1]!);
  if (nestedToolNames.length === 0) return undefined;

  if (nestedToolNames.every((name) => name === "write_stdin")) {
    const calls = [...input.matchAll(/tools\.write_stdin\s*\(\s*\{([\s\S]*?)\}\s*\)/g)];
    if (calls.length === nestedToolNames.length) {
      let sharedSessionId: string | undefined;
      for (const call of calls) {
        const body = call[1] ?? "";
        // Reject object spreads and computed keys because they may carry non-empty stdin.
        if (/(?:^|,)\s*(?:\.\.\.|\[)/.test(body)) return undefined;
        const chars = readJavascriptLiteralProperty(body, "chars");
        const hasChars = hasJavascriptProperty(body, "chars");
        if (hasChars && chars !== "") return undefined;
        const sessionId = readJavascriptLiteralProperty(body, "session_id")
          ?? readJavascriptLiteralProperty(body, "sessionId")
          ?? (calls.length === 1 ? extractSessionIdFromOutput(outputText) : undefined);
        if (!sessionId) return undefined;
        if (sharedSessionId !== undefined && sharedSessionId !== sessionId) return undefined;
        sharedSessionId = sessionId;
      }
      if (sharedSessionId) {
        return {
          category: "polling",
          normalizedCommand: `poll session ${sharedSessionId}`,
        };
      }
    }
    return undefined;
  }

  if (nestedToolNames.every((name) => name === "wait")) {
    const calls = [...input.matchAll(/tools\.wait\s*\(\s*\{([\s\S]*?)\}\s*\)/g)];
    if (calls.length === nestedToolNames.length) {
      let sharedCellId: string | undefined;
      for (const call of calls) {
        const body = call[1] ?? "";
        const cellId = readJavascriptLiteralProperty(body, "cell_id")
          ?? readJavascriptLiteralProperty(body, "cellId")
          ?? (calls.length === 1 ? extractCellIdFromOutput(outputText) : undefined);
        if (!cellId) return undefined;
        if (sharedCellId !== undefined && sharedCellId !== cellId) return undefined;
        sharedCellId = cellId;
      }
      if (sharedCellId) {
        return {
          category: "polling",
          normalizedCommand: `wait cell ${sharedCellId}`,
        };
      }
    }
    return undefined;
  }

  if (nestedToolNames.length !== 1) return undefined;

  const nestedExecCommand = input.match(
    /tools\.exec_command\s*\(\s*\{([\s\S]*?)\}\s*\)/,
  );
  const nestedCommand = nestedExecCommand
    ? readJavascriptLiteralProperty(nestedExecCommand[1] ?? "", "cmd")
    : undefined;
  const pureSleep = nestedCommand?.trim().match(/^sleep\s+(\d+(?:\.\d+)?)$/);
  if (pureSleep?.[1]) {
    return {
      category: "polling",
      normalizedCommand: `sleep ${pureSleep[1]}`,
    };
  }
  return undefined;
}

/**
 * Recognizes Codex `wait` / `write_stdin` responses that yielded without
 * producing any new command or cell output (for example empty strings or
 * `"Script running with cell ID <id>\nOutput:\n(empty)"`).
 */
export function isEmptyPollingOutput(output: string | undefined): boolean {
  if (output === undefined) return true;
  const trimmed = output.trim();
  if (!trimmed || trimmed.toLowerCase() === "(empty)") return true;
  if (/\b(?:Process exited with code|Script completed|Script failed)\b/i.test(trimmed)) {
    return false;
  }
  const hasRunningBanner =
    /\bScript running with cell ID\s+\S+/i.test(trimmed)
    || /\bProcess running with session ID\s+\S+/i.test(trimmed);
  if (!hasRunningBanner) return false;
  const outputSection = trimmed.match(/\bOutput\s*:\s*([\s\S]*)$/i);
  if (outputSection) {
    const body = (outputSection[1] ?? "").trim().toLowerCase();
    return body.length === 0 || body === "(empty)";
  }
  const nonMetadataLines = trimmed
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) =>
      line.length > 0
      && !/^(?:Chunk ID|Wall time|Original token count)\s*:/i.test(line)
      && !/^Script running with cell ID\s+\S+\.?$/i.test(line)
      && !/^Process running with session ID\s+\S+\.?$/i.test(line),
    );
  return nonMetadataLines.length === 0;
}

export function extractCellIdFromOutput(
  output: string | undefined,
): string | undefined {
  return output?.match(/\bScript running with cell ID\s+[`"'(]*([^\s.,:;`"'()]+)/i)?.[1];
}

export function extractSessionIdFromOutput(
  output: string | undefined,
): string | undefined {
  return output?.match(/\bProcess running with session ID\s+[`"'(]*([^\s.,:;`"'()]+)/i)?.[1];
}

export function extractPollingYieldTimeMs(params: {
  args?: Record<string, unknown>;
  toolName: string;
}): number | undefined {
  const direct =
    readNonNegativeNumber(params.args, "yield_time_ms")
    ?? readNonNegativeNumber(params.args, "yieldTimeMs");
  if (direct !== undefined) {
    return direct;
  }
  if (params.toolName !== "exec") {
    return undefined;
  }
  const input = readString(params.args, "input") ?? readString(params.args, "code");
  if (!input || input.length > CODE_MODE_POLLING_SCRIPT_MAX_CHARS) {
    return undefined;
  }
  const calls = [
    ...input.matchAll(/tools\.(?:write_stdin|wait)\s*\(\s*\{([\s\S]*?)\}\s*\)/g),
  ];
  let maxYield: number | undefined;
  for (const call of calls) {
    const body = call[1] ?? "";
    const raw =
      readJavascriptLiteralProperty(body, "yield_time_ms")
      ?? readJavascriptLiteralProperty(body, "yieldTimeMs");
    if (raw === undefined) continue;
    const parsed = Number(raw.replaceAll("_", ""));
    if (Number.isFinite(parsed) && parsed >= 0) {
      maxYield = maxYield === undefined ? Math.floor(parsed) : Math.max(maxYield, Math.floor(parsed));
    }
  }
  return maxYield;
}

export function pollingMetadataFromNotification(params: {
  notification: AppServerNotification;
  hadOutputDeltaSinceLastPoll?: boolean;
}): PollingObservationMetadata | undefined {
  if (params.notification.method === "item/commandExecution/terminalInteraction") {
    const notificationParams = params.notification.params as { stdin?: string };
    const isPollingRead =
      notificationParams.stdin === undefined
      || notificationParams.stdin.length === 0;
    if (!isPollingRead) return undefined;
    return {
      emptyPollOutput: params.hadOutputDeltaSinceLastPoll !== true,
    };
  }
  if (params.notification.method !== "item/completed") {
    return undefined;
  }
  const notificationParams = readRecord(params.notification.params);
  const item = readRecord(notificationParams?.item);
  if (!item) return undefined;
  const itemType = readString(item, "type");
  if (!itemType || !ACCOUNTED_TOOL_ITEM_TYPES.has(itemType)) return undefined;
  const args = readToolArguments(item);
  const registeredToolName =
    readString(item, "toolName")
    ?? readString(item, "tool_name")
    ?? readString(item, "tool")
    ?? readString(item, "name")
    ?? itemType;
  const toolName = gatewayInvocationName(registeredToolName, args) ?? registeredToolName;
  const output = readToolOutput(item);
  const yieldTimeMs = extractPollingYieldTimeMs({ args, toolName });
  const emptyPollOutput = isEmptyPollingOutput(output.text);
  return {
    emptyPollOutput,
    ...(yieldTimeMs !== undefined ? { yieldTimeMs } : {}),
  };
}

/** Bounded, redacted evidence for the optional Luna polling review. */
export function toolInvocationReviewInputFromNotification(
  notification: AppServerNotification,
): string | undefined {
  if (
    notification.method !== "item/started"
    && notification.method !== "item/completed"
  ) return undefined;
  const params = readRecord(notification.params);
  const item = readRecord(params?.item);
  const args = readToolArguments(item);
  const toolName =
    readString(item, "toolName")
    ?? readString(item, "tool_name")
    ?? readString(item, "tool")
    ?? readString(item, "name");
  if (toolName !== "exec") return undefined;
  const input = readString(args, "input") ?? readString(args, "code");
  if (!input?.trim()) return undefined;
  const redacted = redactCommandText(input.replace(/\s+/g, " ").trim());
  return redacted.length <= CODE_MODE_REVIEW_INPUT_MAX_CHARS
    ? redacted
    : `${redacted.slice(0, CODE_MODE_REVIEW_INPUT_MAX_CHARS)}…`;
}

function readJavascriptLiteralProperty(
  objectBody: string,
  property: string,
): string | undefined {
  const escapedProperty = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = objectBody.match(
    new RegExp(
      `(?:^|[,\\s])(?:["'])?${escapedProperty}(?:["'])?\\s*:\\s*(?:(["'\x60])([\\s\\S]*?)\\1|(-?\\d+(?:_\\d+)*(?:\\.\\d+)?))`,
    ),
  );
  return match?.[2] ?? match?.[3];
}

function hasJavascriptProperty(objectBody: string, property: string): boolean {
  const escapedProperty = property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `(?:^|,)\\s*(?:(["'])${escapedProperty}\\1\\s*:|${escapedProperty}\\s*(?::|,|$))`,
  ).test(objectBody);
}

function pollingTargetIdFromNormalizedCommand(
  command: string | undefined,
): string | undefined {
  return command?.match(/^(?:poll session|wait cell) (.+)$/)?.[1];
}

export function detectNoisyPolling(params: {
  current: PollingToolInvocationRecord;
  recent: PollingToolInvocationRecord[];
  now?: number;
}): NoisyPollingDetection | undefined {
  const current = params.current;
  const isSessionPoll =
    current.toolName === "write_stdin"
    || current.normalizedCommand?.startsWith("poll session ") === true;
  const isDeferredWait =
    current.toolName === "wait"
    || current.normalizedCommand?.startsWith("wait cell ") === true;
  const isShellDelay =
    current.category === "polling"
    && (
      current.toolName === "sleep"
      || current.normalizedCommand === "sleep"
      || current.normalizedCommand?.startsWith("sleep ") === true
    );
  const isTurnScopedPolling = isDeferredWait || isShellDelay;
  if (
    (!isSessionPoll && !isTurnScopedPolling) ||
    current.category !== "polling" ||
    (isTurnScopedPolling
      ? !current.turnId
      : (!current.sessionId && !current.processId))
  ) {
    return undefined;
  }

  const now = params.now ?? current.observedAt;
  const lookbackSince = now - NOISY_POLL_LOOKBACK_MS;
  const uniqueRecords = new Map<string, PollingToolInvocationRecord>();
  for (const record of [...params.recent, current]) {
    uniqueRecords.set(record.invocationId, record);
  }
  const records = [...uniqueRecords.values()]
    .filter(
      (record) =>
        record.toolName === current.toolName &&
        record.category === "polling" &&
        record.observedAt >= lookbackSince &&
        (isTurnScopedPolling
          ? record.turnId === current.turnId
          : (
              (!current.sessionId || record.sessionId === current.sessionId) &&
              (!current.processId || record.processId === current.processId)
            )),
    )
    .sort((left, right) => left.observedAt - right.observedAt);

  if (records.length < NOISY_POLL_MIN_INVOCATIONS) {
    return undefined;
  }

  const intervals = records
    .slice(1)
    .map((record, index) => record.observedAt - records[index]!.observedAt);
  const pollLikeIntervals = intervals.filter(
    (interval) =>
      interval >= NOISY_POLL_MIN_INTERVAL_MS &&
      interval <= NOISY_POLL_MAX_INTERVAL_MS,
  );
  const recentFive = records.slice(-NOISY_POLL_MIN_INVOCATIONS);
  const recentFiveIntervals = recentFive
    .slice(1)
    .map((record, index) => record.observedAt - recentFive[index]!.observedAt);
  const isShortEmptyPollBurst =
    (isSessionPoll || isDeferredWait)
    && recentFive.every((record) =>
      record.emptyPollOutput === true
      || (record.emptyPollOutput === undefined && record.outputChars === 0)
      || (record.yieldTimeMs !== undefined && record.yieldTimeMs <= SHORT_POLL_YIELD_THRESHOLD_MS),
    )
    && recentFiveIntervals.every(
      (interval) => interval >= 0 && interval <= NOISY_POLL_MAX_INTERVAL_MS,
    )
    && (
      recentFive[recentFive.length - 1]!.observedAt - recentFive[0]!.observedAt > 0
      || recentFive.some(
        (record) => record.yieldTimeMs !== undefined && record.yieldTimeMs <= SHORT_POLL_YIELD_THRESHOLD_MS,
      )
    );
  const totalOutputChars = records.reduce(
    (sum, record) => sum + record.outputChars,
    0,
  );
  if (
    pollLikeIntervals.length < NOISY_POLL_MIN_INVOCATIONS - 1
    && !isShortEmptyPollBurst
  ) {
    return undefined;
  }

  const averageIntervalMs = Math.round(
    intervals.reduce((sum, interval) => sum + interval, 0) / intervals.length,
  );
  const estimatedOutputTokens = Math.ceil(totalOutputChars / OUTPUT_TOKEN_CHAR_RATIO);
  const sessionLabel = isTurnScopedPolling
    ? "the current turn"
    : current.sessionId
      ? `session ${current.sessionId}`
      : `process ${current.processId}`;
  const message =
    `${records.length.toLocaleString()} queued checks on ${sessionLabel} are repeatedly waking the model and replaying its accumulated context. The checks returned ${totalOutputChars.toLocaleString()} chars (~${estimatedOutputTokens.toLocaleString()} output tokens), but replay cost applies even when they return little or nothing.`;
  const suggestedPrompt = buildToolInvocationSteeringPrompt({
    invocation: current,
    reason: "repeated queued checks are waking the model and replaying accumulated context",
  });

  const retainedRecords = records.length > MAX_INCIDENT_RETAINED_CASES
    ? records.slice(-MAX_INCIDENT_RETAINED_CASES)
    : records;

  return {
    alert: {
      alertId: [
        "noisy-polling",
        current.backend,
        current.threadId,
        current.turnId ?? "no-turn",
      ].join(":"),
      averageIntervalMs,
      backend: current.backend,
      createdAt: now,
      estimatedOutputTokens,
      firstObservedAt: records[0]!.observedAt,
      invocationCount: records.length,
      kind: "noisy-polling",
      lastObservedAt: records[records.length - 1]!.observedAt,
      message,
      ...(current.processId ? { processId: current.processId } : {}),
      ...(current.sessionId ? { sessionId: current.sessionId } : {}),
      severity: "warning",
      suggestedPrompt,
      threadId: current.threadId,
      ...(current.turnId ? { turnId: current.turnId } : {}),
      toolName: current.toolName,
      totalOutputChars,
      updatedAt: now,
    },
    cases: Object.fromEntries(retainedRecords.map((record) => [
      record.invocationId,
      { outputChars: record.outputChars },
    ])),
    invocationIds: retainedRecords.map((record) => record.invocationId),
    lookbackSince,
  };
}

export function detectLargeToolOutput(params: {
  current: ThreadToolInvocationRecord;
  policy?: DesktopToolOutputAlertPolicy;
  previousOutputChars?: number;
  now?: number;
}): LargeToolOutputDetection | undefined {
  const current = params.current;
  const policy = params.policy ?? DESKTOP_TOOL_OUTPUT_ALERT_POLICY_DEFAULT;
  const warningOutputChars = toolOutputWarningChars(
    policy.repeatedLargeOutputMinimumPercent,
  );
  const previousOutputChars = params.previousOutputChars ?? 0;
  const crossedWarning =
    previousOutputChars < warningOutputChars
    && current.outputChars >= warningOutputChars;
  const crossedCritical =
    previousOutputChars < LARGE_OUTPUT_CRITICAL_CHARS
    && current.outputChars >= LARGE_OUTPUT_CRITICAL_CHARS;
  const warningEligible =
    policy.repeatedLargeOutputsEnabled
    && current.outputChars >= warningOutputChars;
  const criticalEligible =
    policy.outputCapHitsEnabled
    && current.outputChars >= LARGE_OUTPUT_CRITICAL_CHARS;
  const terminal = current.status !== "in_progress";
  if (
    (!warningEligible && !criticalEligible)
    || (
      !(policy.repeatedLargeOutputsEnabled && crossedWarning)
      && !(policy.outputCapHitsEnabled && crossedCritical)
      && !terminal
    )
  ) {
    return undefined;
  }

  const now = params.now ?? current.observedAt;
  const critical = criticalEligible;
  const estimatedCapPercentage = Math.max(
    1,
    Math.round(current.outputChars / LARGE_OUTPUT_CRITICAL_CHARS * 100),
  );
  const message = critical
    ? `This tool produced ${current.outputChars.toLocaleString()} characters (~${current.estimatedOutputTokens.toLocaleString()} tokens), reaching or exceeding the observed model-visible output cap. The retained portion will replay on subsequent inference items.`
    : `This tool has produced ${current.outputChars.toLocaleString()} characters (~${current.estimatedOutputTokens.toLocaleString()} tokens), about ${estimatedCapPercentage.toLocaleString()}% of the observed model-visible output cap. Continuing unfiltered will enlarge every later context replay.`;
  const noisyReason = critical
    ? "output reached or exceeded the observed model-visible cap"
    : "large output will be replayed on later inference items";
  const suggestedPrompt = buildToolInvocationSteeringPrompt({
    invocation: {
      ...current,
      outputState: current.outputTruncated ? "truncated" : "available",
    },
    reason: noisyReason,
  });

  return {
    alert: {
      alertId: [
        "large-output",
        current.backend,
        current.threadId,
        current.turnId ?? "no-turn",
      ].join(":"),
      backend: current.backend,
      createdAt: now,
      estimatedOutputTokens: current.estimatedOutputTokens,
      firstObservedAt: current.startedAt ?? current.observedAt,
      invocationCount: 1,
      kind: "large-output",
      lastObservedAt: current.observedAt,
      message,
      ...(current.processId ? { processId: current.processId } : {}),
      ...(current.sessionId ? { sessionId: current.sessionId } : {}),
      severity: critical ? "critical" : "warning",
      suggestedPrompt,
      threadId: current.threadId,
      ...(current.turnId ? { turnId: current.turnId } : {}),
      toolName: current.toolName,
      totalOutputChars: current.outputChars,
      updatedAt: now,
    },
    cases: {
      [current.invocationId]: { outputChars: current.outputChars },
    },
    invocationIds: [current.invocationId],
  };
}

export function toolAccountingLookbackSince(now: number): number {
  return now - NOISY_POLL_LOOKBACK_MS;
}

function emptyInvocationMetrics(
  metrics: ToolInvocationOutputMetrics,
): Pick<
  ThreadToolInvocationRecord,
  | "debugLines"
  | "errorLines"
  | "estimatedOutputTokens"
  | "infoLines"
  | "noisy"
  | "outputChars"
  | "outputLines"
  | "warningLines"
> {
  return {
    debugLines: metrics.debugLines,
    errorLines: metrics.errorLines,
    estimatedOutputTokens: metrics.estimatedOutputTokens,
    infoLines: metrics.infoLines,
    noisy: false,
    outputChars: metrics.outputChars,
    outputLines: metrics.outputLines,
    warningLines: metrics.warningLines,
  };
}

function buildToolInvocationId(params: {
  backend: string;
  threadId: string;
  turnId?: string;
  itemId: string;
}): string {
  return [
    "tool",
    params.backend,
    params.threadId,
    params.turnId ?? "no-turn",
    params.itemId,
  ].join(":");
}

function normalizeToolInvocationStatus(params: {
  exitCode?: number;
  method: "item/started" | "item/completed";
  status: string | undefined;
  success?: boolean;
}): ThreadToolInvocationStatus {
  if (params.method === "item/started") {
    return "in_progress";
  }
  if (params.status === "failed" || params.success === false) {
    return "failed";
  }
  if (params.exitCode !== undefined && params.exitCode !== 0) {
    return "failed";
  }
  if (params.status === "cancelled" || params.status === "completed") {
    return params.status;
  }
  return "completed";
}

function normalizeShellCommand(command: string | undefined): string | undefined {
  if (!command) {
    return undefined;
  }
  const unwrapped = unwrapAutomaticTokenMiserCommand(command);
  const source = unwrapped !== undefined ? unwrapped : command;
  const trimmed = source.replace(/\s+/g, " ").trim();
  if (!trimmed) {
    return undefined;
  }
  const shellMatch = trimmed.match(/^\/?(?:bin\/)?(?:ba|z|)sh\s+-lc\s+['"](.+)['"]$/);
  return redactCommandText(shellMatch?.[1]?.trim() || trimmed);
}

function categoryForToolName(toolName: string): ThreadToolInvocationCategory {
  if (/^mcp(?:__|ToolCall$)/i.test(toolName) || toolName.includes("mcp")) {
    return "mcp";
  }
  const lower = toolName.toLowerCase();
  if (
    FILE_READ_TOOL_NAMES.has(lower)
    || IMAGE_READ_TOOL_NAMES.has(lower)
    || FILE_MUTATION_TOOL_NAMES.has(lower)
    || lower === "list_files"
    || lower === "list_dir"
  ) {
    return "file-io";
  }
  if (lower === "search_code" || lower === "grep" || lower === "glob") {
    return "search";
  }
  if (toolName === "exec_command" || toolName === "commandExecution") {
    return "shell";
  }
  return "unknown";
}

function categoryForCommand(command: string): ThreadToolInvocationCategory {
  const lower = command.toLowerCase();
  const first = lower.split(/\s+/)[0] ?? "";
  if (first === "sleep") {
    return "polling";
  }
  if (first === "git") {
    return "git";
  }
  if (["rg", "grep", "find"].includes(first)) {
    return "search";
  }
  if (["cat", "head", "tail", "sed", "awk", "ls", "wc"].includes(first)) {
    return "file-io";
  }
  if (["npm", "pnpm", "yarn", "bun", "npx"].includes(first)) {
    return "package-manager";
  }
  if (
    first === "sbt" ||
    first === "mvn" ||
    first === "gradle" ||
    lower.includes(" test") ||
    lower.includes(" vitest") ||
    lower.includes(" jest")
  ) {
    return "build-test";
  }
  return "shell";
}

function splitOutputLines(text: string): string[] {
  if (!text) {
    return [];
  }
  const lines = text.split(/\r\n|\r|\n/);
  if (lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function readToolArguments(
  item: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const args = item?.arguments;
  if (!args) {
    return undefined;
  }
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args) as unknown;
      return readRecord(parsed);
    } catch {
      return undefined;
    }
  }
  return readRecord(args);
}

function readToolOutput(
  item: Record<string, unknown> | undefined,
  options?: { computeImageFingerprint?: boolean },
): {
  text?: string;
  truncated?: boolean;
  imageCount: number;
  imageChars: number;
  imageFingerprint?: string;
} {
  const data = readRecord(item?.data);
  const value = [
    item?.aggregatedOutput,
    item?.aggregated_output,
    item?.functionCallOutput,
    data?.aggregatedOutput,
    data?.aggregated_output,
    data?.output,
    data?.text,
    data?.result,
    item?.result,
    item?.output,
    item?.stdout,
    item?.stderr,
  ].find((candidate) => candidate !== undefined && candidate !== null);
  let text = serializeToolOutputValue(value);
  let imageCount = 0;
  let imageChars = 0;
  const imagePayloads: string[] = [];

  const contentCandidate =
    item?.contentItems
    ?? item?.content_items
    ?? item?.content
    ?? data?.contentItems
    ?? data?.content_items
    ?? data?.content;
  if (Array.isArray(contentCandidate)) {
    const extracted = extractContentBlocksPayload(contentCandidate, options?.computeImageFingerprint === true);
    imageCount += extracted.imageCount;
    imageChars += extracted.imageChars;
    if (extracted.imagePayloads.length > 0) {
      imagePayloads.push(...extracted.imagePayloads);
    }
    if (text === undefined && extracted.text !== undefined) {
      text = extracted.text;
    }
  }
  const imagesCandidate = item?.images ?? data?.images;
  if (Array.isArray(imagesCandidate)) {
    for (const entry of imagesCandidate) {
      const record = readRecord(entry);
      if (!record) continue;
      imageCount += 1;
      const url = readString(record, "url") ?? readString(record, "imageUrl");
      const rawData = readString(record, "data");
      imageChars += measureImagePayloadChars(url, rawData);
      if (options?.computeImageFingerprint) {
        const payload = rawData || url;
        if (payload) {
          imagePayloads.push(payload);
        }
      }
    }
  }
  const truncated =
    readBoolean(data, "outputTruncated") ??
    readBoolean(data, "output_truncated") ??
    readBoolean(data, "truncated") ??
    readBoolean(item, "outputTruncated") ??
    readBoolean(item, "output_truncated") ??
    readBoolean(item, "truncated");
  const imageFingerprint =
    options?.computeImageFingerprint && imagePayloads.length > 0
      ? fingerprintStrings(imagePayloads)
      : undefined;
  return {
    text,
    truncated,
    imageCount,
    imageChars,
    ...(imageFingerprint ? { imageFingerprint } : {}),
  };
}

function extractContentBlocksPayload(
  blocks: unknown[],
  collectImagePayloads: boolean,
): {
  text?: string;
  imageCount: number;
  imageChars: number;
  imagePayloads: string[];
} {
  const textParts: string[] = [];
  const imagePayloads: string[] = [];
  let imageCount = 0;
  let imageChars = 0;
  for (const entry of blocks) {
    const block = readRecord(entry);
    if (!block) continue;
    const type = readString(block, "type")?.toLowerCase();
    if (type === "inputtext" || type === "text") {
      const blockText = readString(block, "text");
      if (blockText !== undefined) {
        textParts.push(blockText);
      }
      continue;
    }
    if (type === "inputimage" || type === "image") {
      imageCount += 1;
      const source = readRecord(block.source);
      const imageUrl =
        readString(block, "imageUrl")
        ?? readString(block, "image_url")
        ?? readString(block, "url");
      const rawData =
        readString(block, "data")
        ?? readString(source, "data");
      imageChars += measureImagePayloadChars(imageUrl, rawData);
      if (collectImagePayloads) {
        const payload = rawData || imageUrl;
        if (payload) {
          imagePayloads.push(payload);
        }
      }
    }
  }
  return {
    ...(textParts.length > 0 ? { text: textParts.join("\n") } : {}),
    imageCount,
    imageChars,
    imagePayloads,
  };
}

function fingerprintStrings(parts: string[]): string {
  let hash = 2166136261;
  let totalLength = 0;
  for (const part of parts) {
    totalLength += part.length;
    for (let i = 0; i < part.length; i += 1) {
      hash ^= part.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    hash ^= 0x1f;
    hash = Math.imul(hash, 16777619);
  }
  return `${(hash >>> 0).toString(16).padStart(8, "0")}:${totalLength}`;
}

function measureImagePayloadChars(
  url: string | undefined,
  data: string | undefined,
): number {
  if (data && data.length > 0) {
    return data.length;
  }
  if (url && url.startsWith("data:")) {
    return url.length;
  }
  return 0;
}

function extractTargetPath(
  item: Record<string, unknown> | undefined,
  args: Record<string, unknown> | undefined,
): string | undefined {
  const candidate =
    readString(args, "file_path")
    ?? readString(args, "filePath")
    ?? readString(args, "path")
    ?? readString(args, "Path")
    ?? readString(args, "TargetFile")
    ?? readString(args, "target_file")
    ?? readString(item, "path")
    ?? readString(item, "filePath")
    ?? readString(item, "file_path");
  const trimmed = candidate?.trim();
  return trimmed || undefined;
}

function formatReadRangeSuffix(args: Record<string, unknown> | undefined): string {
  if (!args) return "";
  const startLine =
    readNumber(args, "StartLine")
    ?? readNumber(args, "start_line")
    ?? readNumber(args, "startLine")
    ?? readNumber(args, "offset");
  const endLine =
    readNumber(args, "EndLine")
    ?? readNumber(args, "end_line")
    ?? readNumber(args, "endLine");
  const limit = readNumber(args, "limit");
  if (startLine !== undefined && endLine !== undefined) {
    return `#L${startLine}-L${endLine}`;
  }
  if (startLine !== undefined && limit !== undefined) {
    return `#L${startLine}+${limit}`;
  }
  if (startLine !== undefined) {
    return `#L${startLine}`;
  }
  if (limit !== undefined) {
    return `#N${limit}`;
  }
  return "";
}

function isImageReadItem(params: {
  imageCount: number;
  itemType: string;
  targetPath?: string;
  toolName: string;
}): boolean {
  if (params.itemType === "imageView") return true;
  const lower = params.toolName.toLowerCase();
  if (IMAGE_READ_TOOL_NAMES.has(lower)) return true;
  if (params.imageCount > 0) return true;
  if (
    FILE_READ_TOOL_NAMES.has(lower)
    && params.targetPath
    && IMAGE_FILE_EXTENSION_RE.test(params.targetPath)
  ) {
    return true;
  }
  return false;
}

type TrackedReadEntry = {
  invocationId: string;
  observedAt: number;
  outputChars: number;
  rangeKey: string;
};

type TrackedThreadReadState = {
  fileReadsByPath: Map<string, TrackedReadEntry[]>;
  imageReadsByPath: Map<string, TrackedReadEntry[]>;
};

/**
 * Lightweight, bounded in-memory detector for duplicate file reads, repeated
 * file-read polling (e.g. reading a log every 5s), and duplicate/oversized
 * image reads. Keeps ordinary single reads in memory with zero SQLite writes
 * and emits a detection only when a bloat threshold is crossed.
 */
export class FileAndImageReadTracker {
  private readonly threads = new Map<string, TrackedThreadReadState>();

  clear(backend: AppServerBackendKind, threadId: string): void {
    this.threads.delete(`${backend}:${threadId}`);
  }

  observeNotification(params: {
    backend: AppServerBackendKind;
    largeOutputThresholdChars?: number;
    notification: AppServerNotification;
    now?: number;
  }): ReadBloatDetection | undefined {
    if (params.notification.method !== "item/completed") {
      return undefined;
    }
    const notificationParams = params.notification.params as {
      item?: Record<string, unknown>;
      threadId?: string;
      turnId?: string;
    };
    const item = readRecord(notificationParams.item);
    const threadId = notificationParams.threadId;
    if (!item || !threadId) {
      return undefined;
    }
    const itemType = readString(item, "type");
    const threadKey = `${params.backend}:${threadId}`;

    // Codex emits file edits as `item.type === "fileChange"` (outside
    // ACCOUNTED_TOOL_ITEM_TYPES). Invalidate tracked reads before the tool-item
    // gate so read -> edit -> read sequences are never flagged as duplicates.
    if (itemType === "fileChange") {
      const state = this.threads.get(threadKey);
      if (state) {
        for (const mutatedPath of extractMutationPaths(item, undefined)) {
          const normalizedPath = normalizeTrackedPath(mutatedPath);
          state.fileReadsByPath.delete(normalizedPath);
          state.imageReadsByPath.delete(normalizedPath);
        }
      }
      return undefined;
    }

    if (!itemType || !ACCOUNTED_TOOL_ITEM_TYPES.has(itemType)) {
      return undefined;
    }
    const args = readToolArguments(item);
    const rawToolName =
      itemType === "imageView"
        ? "view_image"
        : readString(item, "toolName")
          ?? readString(item, "tool_name")
          ?? readString(item, "tool")
          ?? readString(item, "name")
          ?? itemType;
    const lowerTool = rawToolName.toLowerCase();
    const targetPath = extractTargetPath(item, args);

    // An edit or write invalidates prior reads of that path so reading before
    // and after modifying a file is never flagged as a duplicate read.
    if (FILE_MUTATION_TOOL_NAMES.has(lowerTool)) {
      const state = this.threads.get(threadKey);
      if (state) {
        for (const mutatedPath of extractMutationPaths(item, args)) {
          const normalizedPath = normalizeTrackedPath(mutatedPath);
          state.fileReadsByPath.delete(normalizedPath);
          state.imageReadsByPath.delete(normalizedPath);
        }
      }
      return undefined;
    }

    const output = readToolOutput(item, { computeImageFingerprint: !targetPath });
    const isImageRead = isImageReadItem({
      imageCount: output.imageCount,
      itemType,
      targetPath,
      toolName: rawToolName,
    });
    const isFileRead = FILE_READ_TOOL_NAMES.has(lowerTool);
    if (!isImageRead && !isFileRead) {
      return undefined;
    }
    const now = params.now ?? Date.now();
    const itemId = readString(item, "id") ?? `tool:${now}`;
    const invocationId = buildToolInvocationId({
      backend: params.backend,
      itemId,
      threadId,
      turnId: notificationParams.turnId,
    });
    const outputChars = (output.text?.length ?? 0) + output.imageChars;

    // For pathless image outputs (e.g. MCP screenshots), key duplicate tracking
    // by content fingerprint so two distinct screenshots are never falsely
    // flagged as duplicates while two identical ones still are.
    const trackedPath = targetPath
      ? normalizeTrackedPath(targetPath)
      : isImageRead
        ? output.imageFingerprint
          ? `inline-image:${output.imageFingerprint}`
          : undefined
        : undefined;
    const buildInvocation = (): ThreadToolInvocationRecord | undefined =>
      toolInvocationFromNotification({
        backend: params.backend,
        includeSmallTools: true,
        largeOutputThresholdChars: params.largeOutputThresholdChars,
        notification: params.notification,
        now,
      });

    const entry: TrackedReadEntry = {
      invocationId,
      observedAt: now,
      outputChars,
      rangeKey: formatReadRangeSuffix(args) || "full",
    };

    if (isImageRead) {
      if (!trackedPath) {
        if (outputChars >= OVERSIZED_IMAGE_READ_CHARS) {
          const invocation = buildInvocation();
          if (!invocation) return undefined;
          return this.buildReadBloatDetection({
            history: [entry],
            invocation,
            kind: "large-output",
            noisyReason: "oversized-image-read",
            now,
            severity: "critical",
            targetPath: invocation.normalizedCommand ?? rawToolName,
          });
        }
        return undefined;
      }
      const state = this.getOrCreateThreadState(threadKey);
      const history = this.appendPathEntry(state.imageReadsByPath, trackedPath, entry);
      if (history.length >= DUPLICATE_IMAGE_READ_THRESHOLD) {
        const invocation = buildInvocation();
        if (!invocation) return undefined;
        return this.buildReadBloatDetection({
          history,
          invocation,
          kind: "large-output",
          noisyReason: "duplicate-image-read",
          now,
          severity: outputChars >= OVERSIZED_IMAGE_READ_CHARS ? "critical" : "warning",
          targetPath: trackedPath,
        });
      }
      if (outputChars >= OVERSIZED_IMAGE_READ_CHARS) {
        const invocation = buildInvocation();
        if (!invocation) return undefined;
        return this.buildReadBloatDetection({
          history: [entry],
          invocation,
          kind: "large-output",
          noisyReason: "oversized-image-read",
          now,
          severity: "critical",
          targetPath: trackedPath,
        });
      }
      return undefined;
    }

    if (!trackedPath) {
      return undefined;
    }
    const state = this.getOrCreateThreadState(threadKey);
    const history = this.appendPathEntry(state.fileReadsByPath, trackedPath, entry);
    const lookbackSince = now - NOISY_POLL_LOOKBACK_MS;
    const recentWindow = history
      .filter((record) => record.observedAt >= lookbackSince)
      .sort((left, right) => left.observedAt - right.observedAt);
    if (recentWindow.length >= NOISY_POLL_MIN_INVOCATIONS) {
      const intervals = recentWindow
        .slice(1)
        .map((record, index) => record.observedAt - recentWindow[index]!.observedAt);
      const pollLikeIntervals = intervals.filter(
        (interval) =>
          interval >= FILE_READ_POLL_MIN_INTERVAL_MS
          && interval <= NOISY_POLL_MAX_INTERVAL_MS,
      );
      if (pollLikeIntervals.length >= NOISY_POLL_MIN_INVOCATIONS - 1) {
        const invocation = buildInvocation();
        if (!invocation) return undefined;
        const averageIntervalMs = Math.round(
          intervals.reduce((sum, value) => sum + value, 0) / intervals.length,
        );
        return this.buildReadBloatDetection({
          averageIntervalMs,
          history: recentWindow,
          invocation,
          kind: "noisy-polling",
          noisyReason: "repeat-file-read-polling",
          now,
          severity: "warning",
          targetPath: trackedPath,
        });
      }
    }

    const sameRangeReads = history.filter((record) => record.rangeKey === entry.rangeKey);
    if (
      sameRangeReads.length >= DUPLICATE_EXACT_FILE_READ_THRESHOLD
      || history.length >= DUPLICATE_ANY_FILE_READ_THRESHOLD
    ) {
      const invocation = buildInvocation();
      if (!invocation) return undefined;
      const matched = sameRangeReads.length >= DUPLICATE_EXACT_FILE_READ_THRESHOLD
        ? sameRangeReads
        : history;
      return this.buildReadBloatDetection({
        history: matched,
        invocation,
        kind: "large-output",
        noisyReason: "duplicate-file-read",
        now,
        severity: "warning",
        targetPath: trackedPath,
      });
    }
    return undefined;
  }

  private getOrCreateThreadState(threadKey: string): TrackedThreadReadState {
    const existing = this.threads.get(threadKey);
    if (existing) {
      this.threads.delete(threadKey);
      this.threads.set(threadKey, existing);
      return existing;
    }
    const created: TrackedThreadReadState = {
      fileReadsByPath: new Map(),
      imageReadsByPath: new Map(),
    };
    this.threads.set(threadKey, created);
    while (this.threads.size > MAX_TRACKED_READ_THREADS) {
      const oldest = this.threads.keys().next().value;
      if (oldest === undefined) break;
      this.threads.delete(oldest);
    }
    return created;
  }

  private appendPathEntry(
    map: Map<string, TrackedReadEntry[]>,
    targetPath: string,
    entry: TrackedReadEntry,
  ): TrackedReadEntry[] {
    const existing = map.get(targetPath) ?? [];
    const next = existing.some((item) => item.invocationId === entry.invocationId)
      ? existing.map((item) => (item.invocationId === entry.invocationId ? entry : item))
      : [...existing.slice(-49), entry];
    map.delete(targetPath);
    map.set(targetPath, next);
    while (map.size > MAX_TRACKED_PATHS_PER_THREAD) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    return next;
  }

  private buildReadBloatDetection(params: {
    averageIntervalMs?: number;
    history: TrackedReadEntry[];
    invocation: ThreadToolInvocationRecord;
    kind: ThreadToolInvocationAlert["kind"];
    noisyReason: ReadBloatReason;
    now: number;
    severity: ThreadToolInvocationAlert["severity"];
    targetPath: string;
  }): ReadBloatDetection {
    const totalOutputChars = params.history.reduce((sum, item) => sum + item.outputChars, 0);
    const estimatedOutputTokens = Math.ceil(totalOutputChars / OUTPUT_TOKEN_CHAR_RATIO);
    const worst = params.history.reduce(
      (best, item) => (item.outputChars > best.outputChars ? item : best),
      params.history[0]!,
    );
    const reasonText =
      params.noisyReason === "repeat-file-read-polling"
        ? `repeated file-read polling on ${params.targetPath}`
        : params.noisyReason === "duplicate-image-read"
          ? `duplicate image read of ${params.targetPath} (${params.history.length}x in thread)`
          : params.noisyReason === "oversized-image-read"
            ? `oversized image read of ${params.targetPath} (${params.invocation.outputChars.toLocaleString()} chars)`
            : `duplicate file read of ${params.targetPath} (${params.history.length}x without edit)`;
    const flaggedInvocation: ThreadToolInvocationRecord = {
      ...params.invocation,
      noisy: true,
      noisyReason: params.noisyReason,
    };
    const suggestedPrompt = buildToolInvocationSteeringPrompt({
      invocation: flaggedInvocation,
      reason: reasonText,
    });
    const message =
      params.noisyReason === "repeat-file-read-polling"
        ? `${params.history.length.toLocaleString()} repeated file-read polls on ${params.targetPath} are repeatedly waking the model and replaying accumulated context (${totalOutputChars.toLocaleString()} chars, ~${estimatedOutputTokens.toLocaleString()} tokens).`
        : params.noisyReason === "duplicate-image-read"
          ? `Image ${params.targetPath} was read ${params.history.length.toLocaleString()} times in this thread (${totalOutputChars.toLocaleString()} chars, ~${estimatedOutputTokens.toLocaleString()} tokens), inflating context replay.`
          : params.noisyReason === "oversized-image-read"
            ? `Oversized image read on ${params.targetPath} produced ${params.invocation.outputChars.toLocaleString()} characters (~${params.invocation.estimatedOutputTokens.toLocaleString()} tokens) that replay on subsequent inference items.`
            : `${params.targetPath} was read ${params.history.length.toLocaleString()} times in this thread without intervening edits (${totalOutputChars.toLocaleString()} chars, ~${estimatedOutputTokens.toLocaleString()} tokens).`;
    const alertId = [
      params.kind,
      params.invocation.backend,
      params.invocation.threadId,
      params.invocation.turnId ?? "no-turn",
    ].join(":");
    const firstObservedAt = params.history.reduce(
      (min, item) => Math.min(min, item.observedAt),
      params.history[0]!.observedAt,
    );
    const lastObservedAt = params.history.reduce(
      (max, item) => Math.max(max, item.observedAt),
      params.history[0]!.observedAt,
    );
    return {
      alert: {
        alertId,
        ...(params.averageIntervalMs !== undefined ? { averageIntervalMs: params.averageIntervalMs } : {}),
        backend: params.invocation.backend,
        createdAt: params.now,
        estimatedOutputTokens,
        firstObservedAt,
        invocationCount: params.history.length,
        invocationIds: params.history.map((item) => item.invocationId),
        kind: params.kind,
        lastObservedAt,
        message,
        severity: params.severity,
        suggestedPrompt,
        threadId: params.invocation.threadId,
        ...(params.invocation.turnId ? { turnId: params.invocation.turnId } : {}),
        toolName: params.invocation.toolName,
        totalOutputChars,
        updatedAt: params.now,
        worstInvocationId: worst.invocationId,
        worstOutputChars: worst.outputChars,
      },
      cases: Object.fromEntries(
        params.history.map((item) => [item.invocationId, { outputChars: item.outputChars }]),
      ),
      invocation: {
        ...flaggedInvocation,
        suggestedPrompt,
      },
      invocationIds: params.history.map((item) => item.invocationId),
      kind: params.kind,
      noisyReason: params.noisyReason,
      targetPath: params.targetPath,
    };
  }
}

function normalizeTrackedPath(rawPath: string): string {
  return redactCommandText(rawPath.replace(/\\/g, "/").trim());
}

function extractMutationPaths(
  item: Record<string, unknown>,
  args: Record<string, unknown> | undefined,
): string[] {
  const paths = new Set<string>();
  const direct = extractTargetPath(item, args);
  if (direct) {
    paths.add(direct);
  }
  const changes = item.changes ?? readRecord(item.data)?.changes;
  if (Array.isArray(changes)) {
    for (const change of changes) {
      const record = readRecord(change);
      const changePath =
        readString(record, "path")
        ?? readString(record, "filePath")
        ?? readString(record, "file_path");
      if (changePath?.trim()) {
        paths.add(changePath.trim());
      }
    }
  }
  const patchText =
    readString(args, "patch")
    ?? readString(args, "input")
    ?? readString(item, "patch");
  if (patchText) {
    for (const match of patchText.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm)) {
      const patchPath = match[1]?.trim();
      if (patchPath) {
        paths.add(patchPath);
      }
    }
  }
  return [...paths];
}

function serializeToolOutputValue(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (value === undefined || value === null) {
    return undefined;
  }
  if (Array.isArray(value) && value.length > 0 && value.every(isTextContentItem)) {
    return value.map((item) => item.text).join("\n");
  }
  try {
    return JSON.stringify(value);
  } catch {
    // App-server notifications are JSON, so this is defensive only. If a
    // malformed in-process test double supplies a cyclic or otherwise
    // unserializable result, skip accounting instead of breaking event fanout.
    return undefined;
  }
}

function isTextContentItem(
  value: unknown,
): value is { type: "input_text" | "output_text" | "text"; text: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    (record.type === "input_text"
      || record.type === "output_text"
      || record.type === "text")
    && typeof record.text === "string"
  );
}

function readExitCode(
  item: Record<string, unknown> | undefined,
): Pick<ThreadToolInvocationRecord, "exitCode"> {
  const data = readRecord(item?.data);
  const value =
    readNumber(item, "exitCode") ??
    readNumber(item, "exit_code") ??
    readNumber(data, "exitCode") ??
    readNumber(data, "exit_code");
  return value === undefined ? {} : { exitCode: value };
}

function readToolSuccess(
  item: Record<string, unknown> | undefined,
): boolean | undefined {
  const data = readRecord(item?.data);
  return (
    readBoolean(item, "success") ??
    readBoolean(item, "ok") ??
    readBoolean(data, "success") ??
    readBoolean(data, "ok")
  );
}

function readRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readString(
  record: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = record?.[key];
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return undefined;
}

function readNumber(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value)
    ? Math.floor(value)
    : undefined;
}

function readNonNegativeNumber(
  record: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = readNumber(record, key);
  return value !== undefined && value >= 0 ? value : undefined;
}

function readBoolean(
  record: Record<string, unknown> | undefined,
  key: string,
): boolean | undefined {
  const value = record?.[key];
  return typeof value === "boolean" ? value : undefined;
}
