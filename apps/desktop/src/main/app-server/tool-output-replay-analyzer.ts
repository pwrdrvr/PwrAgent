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
  const seenMutationEventKeys = new Set<string>();
  const readEventIndexByInvocationId = new Map<string, number>();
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
          const mutationKey = `${entry.id}\0${detail.id}`;
          if (!seenMutationEventKeys.has(mutationKey)) {
            seenMutationEventKeys.add(mutationKey);
            replayReadEvents.push({
              kind: "mutation",
              targetPath: normalizeReplayPath(detail.path),
            });
          }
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
        const isMcpDetail =
          detail.command?.source === "tool"
          && /^mcp__|\bmcp\b/i.test(detail.command.displayCommand);
        const isImageRead =
          hasImages
          || (Boolean(detail.path) && IMAGE_FILE_EXTENSION_RE.test(detail.path!))
          || (detail.command?.rawCommand !== undefined && /\bview_image\b/i.test(detail.command.rawCommand));
        const toolName = toolNameForDetail(detail, isImageRead, isMcpDetail);
        const normalized = normalizeToolInvocationCommand({
          command: detail.command?.rawCommand ?? detail.command?.displayCommand,
          isImageRead: isImageRead && !isMcpDetail,
          ...(detail.path ? { targetPath: detail.path } : {}),
          toolName,
        });
        const category = categoryForReplayDetail(normalized.category, isReadDetail || isImageRead, isMcpDetail);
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
          const readEvent = {
            kind: "read" as const,
            invocationId,
            isImage: isImageRead,
            observedAt,
            rangeKey: trackedReadTarget.rangeKey,
            targetPath: trackedReadTarget.targetPath,
          };
          const existingIndex = readEventIndexByInvocationId.get(invocationId);
          if (existingIndex !== undefined) {
            replayReadEvents[existingIndex] = readEvent;
          } else {
            readEventIndexByInvocationId.set(invocationId, replayReadEvents.length);
            replayReadEvents.push(readEvent);
          }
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
  isMcpDetail: boolean,
): string {
  if (isMcpDetail) {
    return "mcpToolCall";
  }
  if (isImageRead) {
    return "view_image";
  }
  if (!detail.command && detail.kind === "read") {
    return "read_file";
  }
  if (detail.command?.source === "tool") {
    return "toolCall";
  }
  if (detail.command?.source === "agent") {
    return "subAgent";
  }
  return "commandExecution";
}

function categoryForReplayDetail(
  category: ThreadToolInvocationCategory,
  isReadOrImage: boolean,
  isMcpDetail: boolean,
): ThreadToolInvocationCategory {
  if (isMcpDetail) {
    return "mcp";
  }
  if (isReadOrImage) {
    return "file-io";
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
  if (isImageRead && detail.images?.length) {
    // Hash inline data: payloads across all images before falling back to alt
    // text (which is often a shared tool label across distinct captures).
    const dataUrls = detail.images
      .map((image) => image.url)
      .filter((url) => url.startsWith("data:"));
    if (dataUrls.length > 0) {
      const totalChars = dataUrls.reduce((sum, url) => sum + url.length, 0);
      return {
        targetPath: `inline-image:${deterministicFindingId(dataUrls).slice("history-tool:".length)}:${totalChars}`,
        rangeKey: "full",
      };
    }
    const first = detail.images[0]!;
    const alt = first.alt?.trim();
    return {
      targetPath: alt ? normalizeReplayPath(alt) : normalizeReplayPath(first.url),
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

type ReplayFileReadEvent = {
  invocationId: string;
  observedAt: number;
  rangeKey: string;
};

type ReplayImageReadEvent = {
  invocationId: string;
  observedAt: number;
};

function isPollLikeFileReadInterval(intervalMs: number): boolean {
  return (
    intervalMs >= FILE_READ_POLL_MIN_INTERVAL_MS
    && intervalMs <= FILE_READ_POLL_MAX_INTERVAL_MS
  );
}

function flushFileReadSegment(
  targetPath: string,
  segment: ReplayFileReadEvent[],
  flag: (invocationId: string, noisyReason: string, reasonText: string) => void,
): void {
  if (segment.length === 0) return;

  let sorted = true;
  for (let i = 1; i < segment.length; i += 1) {
    if (segment[i]!.observedAt < segment[i - 1]!.observedAt) {
      sorted = false;
      break;
    }
  }
  const ordered = sorted
    ? segment
    : [...segment].sort((left, right) => left.observedAt - right.observedAt);

  // Two-pointer sliding window + difference array flags every invocation in a
  // 5-read polling burst in O(k) without downgrading earlier bursts when later
  // reads happen outside the 5-minute window.
  const pollingIds = new Set<string>();
  if (ordered.length >= POLLING_MIN_CASES) {
    const pollDiff = new Int32Array(ordered.length + 1);
    let left = 0;
    let pollIntervalsInWindow = 0;
    for (let right = 1; right < ordered.length; right += 1) {
      if (isPollLikeFileReadInterval(ordered[right]!.observedAt - ordered[right - 1]!.observedAt)) {
        pollIntervalsInWindow += 1;
      }
      while (
        left < right
        && ordered[right]!.observedAt - ordered[left]!.observedAt > FILE_READ_POLL_LOOKBACK_MS
      ) {
        if (isPollLikeFileReadInterval(ordered[left + 1]!.observedAt - ordered[left]!.observedAt)) {
          pollIntervalsInWindow -= 1;
        }
        left += 1;
      }
      if (
        right - left + 1 >= POLLING_MIN_CASES
        && pollIntervalsInWindow >= POLLING_MIN_CASES - 1
      ) {
        pollDiff[left] += 1;
        pollDiff[right + 1] -= 1;
      }
    }
    let activeDepth = 0;
    for (let i = 0; i < ordered.length; i += 1) {
      activeDepth += pollDiff[i]!;
      if (activeDepth > 0) {
        const id = ordered[i]!.invocationId;
        if (!pollingIds.has(id)) {
          pollingIds.add(id);
          flag(
            id,
            "repeat-file-read-polling",
            `repeated file-read polling on ${targetPath}`,
          );
        }
      }
    }
  }

  const rangeCounts = new Map<string, number>();
  for (const item of segment) {
    rangeCounts.set(item.rangeKey, (rangeCounts.get(item.rangeKey) ?? 0) + 1);
  }
  const flaggedDuplicates = new Set<string>();
  for (const item of segment) {
    if (pollingIds.has(item.invocationId) || flaggedDuplicates.has(item.invocationId)) {
      continue;
    }
    const rangeCount = rangeCounts.get(item.rangeKey) ?? 0;
    if (rangeCount >= DUPLICATE_EXACT_FILE_READ_THRESHOLD) {
      flaggedDuplicates.add(item.invocationId);
      flag(
        item.invocationId,
        "duplicate-file-read",
        `duplicate file read of ${targetPath} (${rangeCount}x without edit)`,
      );
    } else if (segment.length >= DUPLICATE_ANY_FILE_READ_THRESHOLD) {
      flaggedDuplicates.add(item.invocationId);
      flag(
        item.invocationId,
        "duplicate-file-read",
        `duplicate file read of ${targetPath} (${segment.length}x without edit)`,
      );
    }
  }
}

function flushImageReadSegment(
  targetPath: string,
  segment: ReplayImageReadEvent[],
  invocationsById: Map<string, ThreadToolInvocationRecord>,
  flag: (invocationId: string, noisyReason: string, reasonText: string) => void,
): void {
  if (segment.length === 0) return;
  if (segment.length >= DUPLICATE_IMAGE_READ_THRESHOLD) {
    const flagged = new Set<string>();
    for (const item of segment) {
      if (flagged.has(item.invocationId)) continue;
      flagged.add(item.invocationId);
      flag(
        item.invocationId,
        "duplicate-image-read",
        `duplicate image read of ${targetPath} (${segment.length}x in thread)`,
      );
    }
    return;
  }
  const sole = segment[0]!;
  const record = invocationsById.get(sole.invocationId);
  if (record && record.outputChars >= OVERSIZED_IMAGE_READ_CHARS && !record.noisyReason) {
    flag(
      sole.invocationId,
      "oversized-image-read",
      `oversized image read of ${targetPath}`,
    );
  }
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
  const fileReads = new Map<string, ReplayFileReadEvent[]>();
  const imageReads = new Map<string, ReplayImageReadEvent[]>();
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
      const pendingFiles = fileReads.get(event.targetPath);
      if (pendingFiles) {
        flushFileReadSegment(event.targetPath, pendingFiles, flag);
        fileReads.delete(event.targetPath);
      }
      const pendingImages = imageReads.get(event.targetPath);
      if (pendingImages) {
        flushImageReadSegment(event.targetPath, pendingImages, invocationsById, flag);
        imageReads.delete(event.targetPath);
      }
      continue;
    }
    if (event.isImage) {
      let list = imageReads.get(event.targetPath);
      if (!list) {
        list = [];
        imageReads.set(event.targetPath, list);
      }
      list.push({
        invocationId: event.invocationId,
        observedAt: event.observedAt,
      });
      continue;
    }
    let list = fileReads.get(event.targetPath);
    if (!list) {
      list = [];
      fileReads.set(event.targetPath, list);
    }
    list.push({
      invocationId: event.invocationId,
      observedAt: event.observedAt,
      rangeKey: event.rangeKey,
    });
  }
  for (const [targetPath, segment] of fileReads) {
    flushFileReadSegment(targetPath, segment, flag);
  }
  for (const [targetPath, segment] of imageReads) {
    flushImageReadSegment(targetPath, segment, invocationsById, flag);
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
    let list = byTurn.get(key);
    if (!list) {
      list = [];
      byTurn.set(key, list);
    }
    list.push(invocation);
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
