import type {
  AppServerBackendKind,
  AppServerThreadActivityDetail,
  AppServerThreadReplay,
  ThreadToolAnalysisCoverage,
  ThreadToolInvocationCategory,
  ThreadToolInvocationRecord,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  TOOL_OUTPUT_WARNING_CHARS,
} from "@pwragent/shared/contracts/tool-output-incidents";
import {
  buildToolInvocationSteeringPrompt,
  buildToolOutputMetrics,
  classifyDeterministicNoisyReason,
  normalizeToolInvocationCommand,
  OVERSIZED_IMAGE_READ_CHARS,
} from "./tool-invocation-accounting";

export const TOOL_OUTPUT_ANALYZER_VERSION = "4";
const POLLING_MIN_CASES = 5;
const FILE_READ_POLL_LOOKBACK_MS = 5 * 60 * 1000;
const FILE_READ_POLL_MIN_INTERVAL_MS = 2_000;
const FILE_READ_POLL_MAX_INTERVAL_MS = 75_000;
const DUPLICATE_EXACT_FILE_READ_THRESHOLD = 3;
const DUPLICATE_ANY_FILE_READ_THRESHOLD = 8;
const DUPLICATE_IMAGE_READ_THRESHOLD = 2;
const IMAGE_FILE_EXTENSION_RE = /\.(?:png|jpe?g|webp|gif|bmp|tiff?|heic)$/i;

export type ToolOutputReplayAnalysis = {
  coverage: ThreadToolAnalysisCoverage;
  invocations: ThreadToolInvocationRecord[];
};

export function analyzeNormalizedToolReplay(params: {
  analyzedAt?: number;
  backend: AppServerBackendKind;
  complete: boolean;
  largeOutputThresholdChars?: number;
  pages: AppServerThreadReplay[];
  threadId: string;
}): ToolOutputReplayAnalysis {
  const analyzedAt = params.analyzedAt ?? Date.now();
  const invocationsById = new Map<string, ThreadToolInvocationRecord>();
  const seenEntryIds = new Set<string>();
  const missingOutputIds = new Set<string>();
  const replayReadEvents: Array<
    | { kind: "mutation"; targetPath: string }
    | {
        kind: "read";
        invocationId: string;
        isImage: boolean;
        observedAt: number;
        rangeKey: string;
        targetPath: string;
      }
  > = [];
  let scannedThrough: string | undefined;

  for (const replay of params.pages) {
    for (const entry of replay.entries) {
      seenEntryIds.add(entry.id);
      scannedThrough = entry.id;
      if (entry.type !== "activity") {
        continue;
      }
      for (const detail of entry.details) {
        if (detail.kind === "write" && detail.path?.trim()) {
          replayReadEvents.push({
            kind: "mutation",
            targetPath: normalizeReplayPath(detail.path),
          });
        }
        const imageMetrics = measureReplayDetailImages(detail);
        const isReadDetail = detail.kind === "read" && Boolean(detail.path?.trim());
        const hasImages = imageMetrics.imageCount > 0;
        if (!detail.command && !isReadDetail && !hasImages) {
          continue;
        }
        const outputState = detail.command
          ? readOutputState(detail)
          : hasImages || detail.markdown
            ? "available"
            : "unavailable";
        const metrics = buildToolOutputMetrics(
          detail.command?.output ?? detail.markdown,
          {
            extraOutputChars: imageMetrics.imageChars,
            outputTruncated: outputState === "truncated",
          },
        );
        const isImageRead =
          hasImages
          || (Boolean(detail.path) && IMAGE_FILE_EXTENSION_RE.test(detail.path!))
          || (detail.command?.rawCommand !== undefined && /\bview_image\b/i.test(detail.command.rawCommand));
        const toolName = toolNameForDetail(detail, isImageRead);
        const normalized = normalizeToolInvocationCommand({
          command: detail.command?.rawCommand ?? detail.command?.displayCommand,
          isImageRead,
          ...(detail.path ? { targetPath: detail.path } : {}),
          toolName,
        });
        const category = categoryForReplayDetail(detail, normalized.category, isReadDetail || isImageRead);
        const observedAt = entry.createdAt ?? entry.turn?.completedAt
          ?? entry.turn?.startedAt ?? analyzedAt;
        const invocationId = deterministicFindingId([
          params.backend,
          params.threadId,
          entry.turn?.id ?? "no-turn",
          entry.id,
          detail.id,
        ]);
        if (outputState === "unavailable" || outputState === "compacted") {
          missingOutputIds.add(invocationId);
        } else {
          missingOutputIds.delete(invocationId);
        }
        const reason = classifyDeterministicNoisyReason({
          category,
          isImageRead,
          largeOutputThresholdChars:
            params.largeOutputThresholdChars ?? TOOL_OUTPUT_WARNING_CHARS,
          outputChars: metrics.outputChars,
          outputState,
        });
        const invocation: ThreadToolInvocationRecord = {
          ...metrics,
          backend: params.backend,
          category,
          ...(entry.turn?.completedAt ? { completedAt: entry.turn.completedAt } : {}),
          ...(detail.command?.exitCode !== undefined
            ? { exitCode: detail.command.exitCode }
            : {}),
          findingId: invocationId,
          invocationId,
          // Normalized activity entries group several protocol items. The
          // command detail id is the identity Tool Calls uses to retrieve the
          // retained output; the entry id cannot locate that detail later.
          itemId: detail.id,
          noisy: Boolean(reason),
          ...(reason ? { noisyReason: reason } : {}),
          ...(normalized.normalizedCommand
            ? { normalizedCommand: normalized.normalizedCommand }
            : {}),
          observedAt,
          outputState,
          source: "history",
          status: activityStatusToInvocationStatus(detail.status ?? entry.status),
          ...(entry.turn?.startedAt ? { startedAt: entry.turn.startedAt } : {}),
          threadId: params.threadId,
          toolName,
          ...(entry.turn?.id ? { turnId: entry.turn.id } : {}),
          updatedAt: analyzedAt,
          outputTruncated: outputState === "truncated",
        };
        invocationsById.set(
          invocationId,
          reason
            ? {
                ...invocation,
                suggestedPrompt: buildToolInvocationSteeringPrompt({
                  invocation,
                  reason: humanizeReason(reason),
                }),
              }
            : invocation,
        );
        const trackedReadTarget = extractReplayReadTarget(detail, normalized.normalizedCommand, isImageRead);
        if (trackedReadTarget) {
          replayReadEvents.push({
            kind: "read",
            invocationId,
            isImage: isImageRead,
            observedAt,
            rangeKey: trackedReadTarget.rangeKey,
            targetPath: trackedReadTarget.targetPath,
          });
        }
      }
    }
  }

  const invocations = [...invocationsById.values()];
  markRepeatedPolling(invocations);
  markDuplicateAndPollingReads(invocationsById, replayReadEvents);
  const entryCount = seenEntryIds.size;
  const missingOutputCount = missingOutputIds.size;
  const complete = params.complete && missingOutputCount === 0;
  const explanation = complete
    ? undefined
    : missingOutputCount > 0
      ? `${missingOutputCount.toLocaleString()} tool result${missingOutputCount === 1 ? " was" : "s were"} unavailable or compacted in normalized replay, so totals are a lower bound.`
      : "The App Server did not provide complete replay pagination, so totals cover only the available normalized history.";
  return {
    coverage: {
      analyzedAt,
      analyzerVersion: TOOL_OUTPUT_ANALYZER_VERSION,
      completeness: complete ? "complete" : "partial",
      entryCount,
      invocationCount: invocations.length,
      missingOutputCount,
      pageCount: params.pages.length,
      ...(scannedThrough ? { scannedThrough } : {}),
      ...(explanation ? { explanation } : {}),
    },
    invocations,
  };
}

function readOutputState(
  detail: AppServerThreadActivityDetail,
): ThreadToolInvocationRecord["outputState"] {
  const output = detail.command?.output;
  const context = [detail.label, detail.markdown, output].filter(Boolean).join(" ");
  if (/compact(?:ed|ion)|removed from context/i.test(context)) {
    return "compacted";
  }
  if (/truncated|additional lines omitted|output clipped/i.test(context)) {
    return "truncated";
  }
  return output === undefined ? "unavailable" : "available";
}

function toolNameForDetail(
  detail: AppServerThreadActivityDetail,
  isImageRead: boolean,
): string {
  if (isImageRead) {
    return "view_image";
  }
  if (!detail.command && detail.kind === "read") {
    return "read_file";
  }
  if (detail.command?.source === "tool") {
    return /^mcp__|\bmcp\b/i.test(detail.command.displayCommand)
      ? "mcpToolCall"
      : "toolCall";
  }
  if (detail.command?.source === "agent") {
    return "subAgent";
  }
  return "commandExecution";
}

function categoryForReplayDetail(
  detail: AppServerThreadActivityDetail,
  category: ThreadToolInvocationCategory,
  isReadOrImage: boolean,
): ThreadToolInvocationCategory {
  if (isReadOrImage) {
    return "file-io";
  }
  if (
    detail.command?.source === "tool"
    && /^mcp__|\bmcp\b/i.test(detail.command.displayCommand)
  ) {
    return "mcp";
  }
  return category;
}

function measureReplayDetailImages(detail: AppServerThreadActivityDetail): {
  imageCount: number;
  imageChars: number;
} {
  const images = detail.images ?? [];
  let imageChars = 0;
  for (const image of images) {
    if (image.url.startsWith("data:")) {
      imageChars += image.url.length;
    }
  }
  return { imageCount: images.length, imageChars };
}

function normalizeReplayPath(raw: string): string {
  return raw.replace(/\\/g, "/").trim();
}

function extractReplayReadTarget(
  detail: AppServerThreadActivityDetail,
  normalizedCommand: string | undefined,
  isImageRead: boolean,
): { targetPath: string; rangeKey: string } | undefined {
  if (detail.path?.trim()) {
    return {
      targetPath: normalizeReplayPath(detail.path),
      rangeKey: detail.label?.trim() || "full",
    };
  }
  if (isImageRead && detail.images?.[0]?.url) {
    return {
      targetPath: detail.images[0].alt?.trim() || detail.images[0].url,
      rangeKey: "full",
    };
  }
  const readMatch = normalizedCommand?.match(/^(?:read_file|view_image)\s+(.+)$/);
  if (readMatch?.[1]) {
    const [pathPart, rangePart] = readMatch[1].split("#");
    return {
      targetPath: normalizeReplayPath(pathPart ?? readMatch[1]),
      rangeKey: rangePart ? `#${rangePart}` : "full",
    };
  }
  return undefined;
}

function markDuplicateAndPollingReads(
  invocationsById: Map<string, ThreadToolInvocationRecord>,
  events: Array<
    | { kind: "mutation"; targetPath: string }
    | {
        kind: "read";
        invocationId: string;
        isImage: boolean;
        observedAt: number;
        rangeKey: string;
        targetPath: string;
      }
  >,
): void {
  const fileReads = new Map<string, Array<{ invocationId: string; observedAt: number; rangeKey: string }>>();
  const imageReads = new Map<string, Array<{ invocationId: string; observedAt: number }>>();
  const flag = (invocationId: string, noisyReason: string, reasonText: string): void => {
    const record = invocationsById.get(invocationId);
    if (!record) return;
    record.noisy = true;
    record.noisyReason = noisyReason;
    record.suggestedPrompt = buildToolInvocationSteeringPrompt({
      invocation: record,
      reason: reasonText,
    });
  };
  for (const event of events) {
    if (event.kind === "mutation") {
      fileReads.delete(event.targetPath);
      imageReads.delete(event.targetPath);
      continue;
    }
    if (event.isImage) {
      const list = [...(imageReads.get(event.targetPath) ?? []), {
        invocationId: event.invocationId,
        observedAt: event.observedAt,
      }];
      imageReads.set(event.targetPath, list);
      const record = invocationsById.get(event.invocationId);
      if (record && record.outputChars >= OVERSIZED_IMAGE_READ_CHARS && !record.noisyReason) {
        flag(
          event.invocationId,
          "oversized-image-read",
          `oversized image read of ${event.targetPath}`,
        );
      }
      if (list.length >= DUPLICATE_IMAGE_READ_THRESHOLD) {
        for (const item of list) {
          flag(
            item.invocationId,
            "duplicate-image-read",
            `duplicate image read of ${event.targetPath} (${list.length}x in thread)`,
          );
        }
      }
      continue;
    }
    const list = [...(fileReads.get(event.targetPath) ?? []), {
      invocationId: event.invocationId,
      observedAt: event.observedAt,
      rangeKey: event.rangeKey,
    }];
    fileReads.set(event.targetPath, list);
    const recent = list
      .filter((item) => item.observedAt >= event.observedAt - FILE_READ_POLL_LOOKBACK_MS)
      .sort((left, right) => left.observedAt - right.observedAt);
    if (recent.length >= POLLING_MIN_CASES) {
      const intervals = recent
        .slice(1)
        .map((item, idx) => item.observedAt - recent[idx]!.observedAt);
      const pollLike = intervals.filter(
        (interval) =>
          interval >= FILE_READ_POLL_MIN_INTERVAL_MS
          && interval <= FILE_READ_POLL_MAX_INTERVAL_MS,
      );
      if (pollLike.length >= POLLING_MIN_CASES - 1) {
        for (const item of recent) {
          flag(
            item.invocationId,
            "repeat-file-read-polling",
            `repeated file-read polling on ${event.targetPath}`,
          );
        }
        continue;
      }
    }
    const sameRange = list.filter((item) => item.rangeKey === event.rangeKey);
    if (
      sameRange.length >= DUPLICATE_EXACT_FILE_READ_THRESHOLD
      || list.length >= DUPLICATE_ANY_FILE_READ_THRESHOLD
    ) {
      const matched = sameRange.length >= DUPLICATE_EXACT_FILE_READ_THRESHOLD ? sameRange : list;
      for (const item of matched) {
        flag(
          item.invocationId,
          "duplicate-file-read",
          `duplicate file read of ${event.targetPath} (${matched.length}x without edit)`,
        );
      }
    }
  }
}

function humanizeReason(reason: string): string {
  return reason.replaceAll("-", " ");
}

function activityStatusToInvocationStatus(
  status: AppServerThreadActivityDetail["status"],
): ThreadToolInvocationRecord["status"] {
  if (status === "in_progress") return "in_progress";
  if (status === "failed") return "failed";
  if (status === "cancelled") return "cancelled";
  return "completed";
}

function markRepeatedPolling(invocations: ThreadToolInvocationRecord[]): void {
  const byTurn = new Map<string, ThreadToolInvocationRecord[]>();
  for (const invocation of invocations) {
    if (invocation.category !== "polling") continue;
    const key = invocation.turnId ?? "no-turn";
    byTurn.set(key, [...(byTurn.get(key) ?? []), invocation]);
  }
  for (const records of byTurn.values()) {
    if (records.length < POLLING_MIN_CASES) continue;
    for (const record of records) {
      record.noisy = true;
      record.noisyReason = "repeat-polling-output";
      record.suggestedPrompt = buildToolInvocationSteeringPrompt({
        invocation: record,
        reason: "repeated polling wakes the model and replays accumulated context",
      });
    }
  }
}

function deterministicFindingId(parts: string[]): string {
  let hash = 2166136261;
  const identity = parts.join("\u001f");
  for (let index = 0; index < identity.length; index += 1) {
    hash ^= identity.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `history-tool:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}
