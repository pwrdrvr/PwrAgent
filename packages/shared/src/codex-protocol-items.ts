import type {
  AppServerItemTimes,
  AppServerMemoryCitation,
  AppServerThreadActivityEntry,
  AppServerThreadActivityDetail,
  AppServerThreadActivityStatus,
  AppServerThreadImageGenerationDetail,
  AppServerThreadImagePart,
  AppServerThreadReasoningEntry,
  AppServerThreadSleepDetail,
  AppServerThreadTurnMetadata,
} from "./contracts/normalized-app-server";

const BASE64_IMAGE_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readString(record: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

function readNumber(record: Record<string, unknown> | undefined, keys: readonly string[]): number | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return value;
    }
  }
  return undefined;
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/** Item and envelope dates are explicitly milliseconds, even for small values. */
export function codexItemTimes(value: unknown, envelope?: Record<string, unknown>): AppServerItemTimes {
  const item = asRecord(value);
  const startedAtMs = readNumber(item, ["startedAtMs"]) ?? readNumber(envelope, ["startedAtMs"]);
  const completedAtMs = readNumber(item, ["completedAtMs"]) ?? readNumber(envelope, ["completedAtMs"]);
  return {
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(completedAtMs !== undefined ? { completedAtMs } : {}),
  };
}

export function codexFileImagePlaceholder(part: Record<string, unknown>): AppServerThreadImagePart | undefined {
  if (part.type !== "image") return undefined;
  const fileId = readString(part, ["fileId"]);
  if (!fileId) return undefined;
  return {
    type: "image",
    // An opaque identity for image deduplication. The unavailable tile never loads it.
    url: `codex-file:${fileId}`,
    alt: "Attached image",
    unavailableReason: `Image unavailable · Codex file ${fileId}`,
  };
}

export function codexMemoryCitation(value: unknown): { memoryCitation?: AppServerMemoryCitation } {
  const citation = asRecord(value);
  if (!citation) return {};
  const entries = Array.isArray(citation.entries) ? citation.entries.flatMap((raw) => {
    const entry = asRecord(raw);
    const path = readString(entry, ["path"]);
    const lineStart = readNumber(entry, ["lineStart"]);
    const lineEnd = readNumber(entry, ["lineEnd"]);
    if (!path || lineStart === undefined || lineEnd === undefined || typeof entry?.note !== "string") return [];
    return [{ path, lineStart, lineEnd, note: entry.note }];
  }) : [];
  const threadIds = readStringArray(citation.threadIds).filter((id) => id.trim());
  return entries.length || threadIds.length ? { memoryCitation: { entries, threadIds } } : {};
}

export function buildCodexHookPromptEntry(
  item: Record<string, unknown>,
  turn?: AppServerThreadTurnMetadata,
): AppServerThreadActivityEntry | undefined {
  if (item.type !== "hookPrompt" || typeof item.id !== "string" || !Array.isArray(item.fragments)) return undefined;
  const details = item.fragments.flatMap((raw, index): AppServerThreadActivityDetail[] => {
    const fragment = asRecord(raw);
    const text = readString(fragment, ["text"]);
    const hookRunId = readString(fragment, ["hookRunId"]);
    if (!text || !hookRunId) return [];
    return [{
      id: `${item.id}-fragment-${index}`,
      kind: "command",
      label: `Hook run ${hookRunId}`,
      hookRunId,
      markdown: text,
    }];
  });
  if (!details.length) return undefined;
  const times = codexItemTimes(item);
  return {
    type: "activity",
    id: item.id,
    hookPrompt: true,
    summary: "Hook prompt",
    details,
    ...times,
    createdAt: times.startedAtMs ?? times.completedAtMs,
    ...(turn ? { turn } : {}),
  };
}

function formatDurationCompact(durationMs: number): string {
  const clamped = Math.max(0, Math.round(durationMs));
  if (clamped < 1_000) {
    return `${clamped}ms`;
  }
  const seconds = clamped / 1_000;
  if (seconds < 60) {
    return seconds >= 10 ? `${Math.round(seconds)}s` : `${seconds.toFixed(1)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  const remSeconds = Math.round(seconds % 60);
  return remSeconds > 0 ? `${minutes}m ${remSeconds}s` : `${minutes}m`;
}

function normalizeImageGenerationStatus(
  rawStatus: string | undefined,
  hasFailure: boolean,
  notificationMethod?: "item/started" | "item/completed",
): AppServerThreadActivityStatus {
  if (hasFailure) {
    return "failed";
  }
  const normalized = rawStatus?.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (!normalized) {
    return notificationMethod === "item/started" ? "in_progress" : "completed";
  }
  if (
    normalized === "in_progress"
    || normalized === "generating"
    || normalized === "partial_image"
    || normalized === "pending"
    || normalized === "running"
  ) {
    return "in_progress";
  }
  if (normalized === "failed" || normalized === "error") {
    return "failed";
  }
  if (normalized === "cancelled" || normalized === "canceled" || normalized === "aborted") {
    return "cancelled";
  }
  return "completed";
}

function formatImageGenerationFailure(rawFailure: unknown): string | undefined {
  const record = asRecord(rawFailure);
  if (!record) return undefined;
  const type = readString(record, ["type"]);
  if (type === "usageLimitExceeded") {
    const limitId = readString(record, ["limitId", "limit_id"]);
    return limitId
      ? `Image generation usage limit exceeded (${limitId}).`
      : "Image generation usage limit exceeded.";
  }
  return readString(record, ["message", "reason", "detail"]) ?? type;
}

function isAbsolutePath(filePath: string): boolean {
  return filePath.startsWith("/") || /^[A-Za-z]:[\\/]/.test(filePath);
}

function defaultPathToFileUrl(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  const prefixed = normalized.startsWith("/") ? normalized : `/${normalized}`;
  return `file://${encodeURI(prefixed)}`;
}

/**
 * Shared live + replay normalizer for Codex `imageGeneration` items.
 */
export function buildCodexImageGenerationDetail(
  item: Record<string, unknown>,
  options: {
    notificationMethod?: "item/started" | "item/completed";
    toFileUrl?: (absolutePath: string) => string;
  } = {},
): AppServerThreadActivityDetail {
  const itemId =
    readString(item, ["id", "itemId", "item_id"]) ?? "image-generation";
  const rawStatus = readString(item, ["status"])
    ?? (options.notificationMethod === "item/started" ? "generating" : "completed");
  const revisedPrompt = readString(item, ["revisedPrompt", "revised_prompt"]);
  const savedPath = readString(item, ["savedPath", "saved_path"]);
  const transparentBackground =
    item.transparentBackground === true || item.transparent_background === true
      ? true
      : item.transparentBackground === false || item.transparent_background === false
        ? false
        : undefined;
  const failureMessage = formatImageGenerationFailure(item.failure);
  const status = normalizeImageGenerationStatus(
    rawStatus,
    Boolean(failureMessage),
    options.notificationMethod,
  );

  const images: AppServerThreadImagePart[] = [];
  const rawResult = readString(item, ["result"]);
  const alt = revisedPrompt ? `Generated image: ${revisedPrompt.slice(0, 120)}` : "Generated image";
  if (rawResult) {
    if (rawResult.startsWith("data:image/")) {
      images.push({ type: "image", url: rawResult, alt });
    } else {
      const compact = rawResult.replace(/\s+/g, "");
      if (compact.length >= 16 && BASE64_IMAGE_PATTERN.test(compact)) {
        images.push({
          type: "image",
          url: `data:image/png;base64,${compact}`,
          alt,
        });
      }
    }
  } else if (savedPath && isAbsolutePath(savedPath)) {
    const fileUrl = (options.toFileUrl ?? defaultPathToFileUrl)(savedPath);
    images.push({
      type: "image",
      url: fileUrl,
      sourceUrl: fileUrl,
      alt,
    });
  }

  const label =
    status === "in_progress"
      ? "Generating image"
      : status === "failed"
        ? "Image generation failed"
        : status === "cancelled"
          ? "Image generation cancelled"
          : "Generated image";

  const imageGeneration: AppServerThreadImageGenerationDetail = {
    status: rawStatus,
    ...(revisedPrompt ? { revisedPrompt } : {}),
    ...(savedPath ? { savedPath } : {}),
    ...(transparentBackground !== undefined ? { transparentBackground } : {}),
    ...(failureMessage ? { failureMessage } : {}),
  };

  return {
    id: itemId,
    kind: "command",
    label,
    ...(savedPath ? { path: savedPath } : {}),
    ...(images.length > 0 ? { images } : {}),
    imageGeneration,
    status,
  };
}

/**
 * Shared live + replay normalizer for Codex `sleep` (`clock.sleep`) items.
 *
 * No signal proves how long a sleep ran. Codex completes a sleep early when
 * new input arrives, and the turn can then complete too, so item/completed
 * reads "Sleep ended · X requested". Replay has no item lifecycle and reads
 * "Sleep requested for X"; its marker says it was replayed, so what the
 * renderer saw live outranks it.
 */
export function buildCodexSleepDetail(
  item: Record<string, unknown>,
  options: { notificationMethod?: "item/started" | "item/completed" } = {},
): AppServerThreadActivityDetail {
  const itemId = readString(item, ["id", "itemId", "item_id"]) ?? "sleep";
  const durationMs = readNumber(item, ["durationMs", "duration_ms"]);
  const durationText = durationMs !== undefined ? formatDurationCompact(durationMs) : undefined;
  const requested: AppServerThreadSleepDetail = durationMs !== undefined ? { requestedDurationMs: durationMs } : {};
  if (options.notificationMethod === "item/started") {
    return {
      id: itemId,
      kind: "command",
      label: durationText ? `Sleeping for ${durationText}` : "Sleeping",
      status: "in_progress",
      sleep: requested,
    };
  }
  if (options.notificationMethod === "item/completed") {
    return {
      id: itemId,
      kind: "command",
      label: durationText ? `Sleep ended · ${durationText} requested` : "Sleep ended",
      status: "completed",
      sleep: requested,
    };
  }
  return {
    id: itemId,
    kind: "command",
    label: durationText ? `Sleep requested for ${durationText}` : "Sleep requested",
    status: "completed",
    sleep: { ...requested, replayed: true },
  };
}

export const CODEX_SLEEP_CANCELLED_LABEL = "Sleep cancelled";

/**
 * A sleep that ends with its turn, before Codex completed it, was cut short:
 * no claim about how long it slept.
 */
export function cancelCodexSleepDetail(
  detail: AppServerThreadActivityDetail,
): AppServerThreadActivityDetail {
  return { ...detail, label: CODEX_SLEEP_CANCELLED_LABEL, status: "cancelled" };
}

const REASONING_PREVIEW_MAX_LENGTH = 96;
const REASONING_PREVIEW_SCAN_LIMIT = 256;
const REASONING_MAX_TRAILING_LINE_SCAN = 1_024;

function isReasoningWhitespaceCode(code: number): boolean {
  return (
    code === 32
    || code === 9
    || code === 10
    || code === 13
    || code === 11
    || code === 12
    || code === 160
  );
}

function extractLeadingReasoningPreviewSlice(part: string): string | undefined {
  let start = 0;
  while (start < part.length && isReasoningWhitespaceCode(part.charCodeAt(start))) {
    start += 1;
  }
  if (start >= part.length) {
    return undefined;
  }
  return part.slice(start, start + REASONING_PREVIEW_SCAN_LIMIT);
}

function extractTrailingReasoningLineSlice(part: string): string | undefined {
  // Scan backward from the end with a strict character bound so streaming
  // preview extraction stays O(1) per chunk even on huge newline-free blocks.
  let end = part.length;
  while (end > 0 && isReasoningWhitespaceCode(part.charCodeAt(end - 1))) {
    end -= 1;
  }
  if (end === 0) {
    return undefined;
  }
  const scanFloor = Math.max(0, end - REASONING_MAX_TRAILING_LINE_SCAN);
  let lineStart = end;
  let hitLineBreak = false;
  while (lineStart > scanFloor) {
    const code = part.charCodeAt(lineStart - 1);
    if (code === 10 || code === 13) {
      hitLineBreak = true;
      break;
    }
    lineStart -= 1;
  }
  if (!hitLineBreak && scanFloor > 0) {
    const tailFloor = Math.max(scanFloor, end - REASONING_PREVIEW_SCAN_LIMIT);
    let tailStart = tailFloor;
    while (tailStart < end && !isReasoningWhitespaceCode(part.charCodeAt(tailStart))) {
      tailStart += 1;
    }
    while (tailStart < end && isReasoningWhitespaceCode(part.charCodeAt(tailStart))) {
      tailStart += 1;
    }
    return part.slice(tailStart < end ? tailStart : tailFloor, end);
  }
  while (lineStart < end && isReasoningWhitespaceCode(part.charCodeAt(lineStart))) {
    lineStart += 1;
  }
  if (lineStart >= end) {
    return undefined;
  }
  const boundedEnd = Math.min(end, lineStart + REASONING_PREVIEW_SCAN_LIMIT);
  return part.slice(lineStart, boundedEnd);
}

function extractReasoningPreviewSource(
  parts: readonly string[],
  preferLatest: boolean,
): string | undefined {
  if (!preferLatest) {
    for (let index = 0; index < parts.length; index += 1) {
      const slice = extractLeadingReasoningPreviewSlice(parts[index]!);
      if (slice !== undefined) {
        return slice;
      }
    }
    return undefined;
  }
  for (let index = parts.length - 1; index >= 0; index -= 1) {
    const slice = extractTrailingReasoningLineSlice(parts[index]!);
    if (slice !== undefined) {
      return slice;
    }
  }
  return undefined;
}

function formatBoundedReasoningPreview(source: string): string | undefined {
  const singleLine = source.replace(/\s+/g, " ").replace(/^\*\*(.+?)\*\*/, "$1").trim();
  if (!singleLine) {
    return undefined;
  }
  return singleLine.length > REASONING_PREVIEW_MAX_LENGTH
    ? `${singleLine.slice(0, REASONING_PREVIEW_MAX_LENGTH - 1).trimEnd()}…`
    : singleLine;
}

/**
 * Compute a bounded 1-line preview (<= 96 chars) for a reasoning block.
 * In-progress entries preview their latest trailing line; settled entries
 * preview their opening line, or reuse the owner-supplied `preview` when the
 * full body is deferred.
 */
export function summarizeReasoningPreview(
  entry: Pick<AppServerThreadReasoningEntry, "status" | "summary" | "content" | "preview">,
): string | undefined {
  const preferLatest = entry.status === "in_progress";
  const summarySource = extractReasoningPreviewSource(entry.summary, preferLatest);
  const source = summarySource ?? extractReasoningPreviewSource(entry.content, preferLatest);
  if (source) {
    return formatBoundedReasoningPreview(source);
  }
  return entry.preview ? formatBoundedReasoningPreview(entry.preview) : undefined;
}

/** True when inline `summary` or `content` arrays carry non-whitespace text. */
export function hasInlineReasoningBodyText(
  entry: Pick<AppServerThreadReasoningEntry, "summary" | "content">,
): boolean {
  return (
    entry.summary.some((part) => /\S/.test(part))
    || entry.content.some((part) => /\S/.test(part))
  );
}

export function hasReasoningEntryText(
  entry: Pick<AppServerThreadReasoningEntry, "summary" | "content" | "bodyDeferred" | "preview">,
): boolean {
  return (
    hasInlineReasoningBodyText(entry)
    || entry.bodyDeferred === true
    || (typeof entry.preview === "string" && /\S/.test(entry.preview))
  );
}

/**
 * Normalize a Codex `reasoning` wire item into `AppServerThreadReasoningEntry`.
 * Used by both replay hydration and live `item/started` / `item/completed`.
 */
export function buildCodexReasoningEntry(
  item: Record<string, unknown>,
  options: {
    createdAt?: number;
    completedAt?: number;
    status?: AppServerThreadActivityStatus;
    turn?: AppServerThreadTurnMetadata;
    existing?: AppServerThreadReasoningEntry;
  } = {},
): AppServerThreadReasoningEntry | undefined {
  const itemId = readString(item, ["id", "itemId", "item_id"]);
  if (!itemId) {
    return undefined;
  }
  const incomingSummary = readStringArray(item.summary);
  const incomingContent = readStringArray(item.content);
  const hasIncomingSummary = incomingSummary.some((part) => /\S/.test(part));
  const hasIncomingContent = incomingContent.some((part) => /\S/.test(part));
  const hasIncomingBody = hasInlineReasoningBodyText({
    summary: incomingSummary,
    content: incomingContent,
  });
  const preserveDeferred = Boolean(options.existing?.bodyDeferred && !hasIncomingBody);
  const summary = preserveDeferred
    ? (options.existing?.summary ?? [])
    : hasIncomingSummary
      ? incomingSummary
      : (options.existing?.summary.some((part) => /\S/.test(part))
        ? options.existing.summary
        : (incomingSummary.length > 0 ? incomingSummary : (options.existing?.summary ?? [])));
  const content = preserveDeferred
    ? (options.existing?.content ?? [])
    : hasIncomingContent
      ? incomingContent
      : (options.existing?.content.some((part) => /\S/.test(part))
        ? options.existing.content
        : (incomingContent.length > 0 ? incomingContent : (options.existing?.content ?? [])));
  const times = { ...codexItemTimes(options.existing ?? {}), ...codexItemTimes(item) };
  const createdAt = times.startedAtMs ?? options.existing?.createdAt ?? options.createdAt;
  const completedAt = times.completedAtMs ?? options.completedAt ?? options.existing?.completedAt;
  const durationMs =
    readNumber(item, ["durationMs", "duration_ms"])
    ?? (typeof createdAt === "number" && typeof completedAt === "number" && completedAt >= createdAt
      ? completedAt - createdAt
      : options.existing?.durationMs);

  return {
    type: "reasoning",
    ...times,
    id: itemId,
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(options.status ? { status: options.status } : {}),
    summary,
    content,
    ...(preserveDeferred && options.existing?.preview !== undefined
      ? { preview: options.existing.preview }
      : {}),
    ...(preserveDeferred ? { bodyDeferred: true } : {}),
    ...(preserveDeferred && options.existing?.bodyRef
      ? { bodyRef: options.existing.bodyRef }
      : {}),
    ...(options.turn ?? options.existing?.turn
      ? { turn: options.turn ?? options.existing?.turn }
      : {}),
  };
}

export type CodexReasoningDeltaNotification =
  | {
      method: "item/reasoning/summaryPartAdded";
      params: {
        itemId: string;
        summaryIndex: number;
        turnId?: string;
      };
    }
  | {
      method: "item/reasoning/summaryTextDelta";
      params: {
        itemId: string;
        summaryIndex: number;
        delta: string;
        turnId?: string;
      };
    }
  | {
      method: "item/reasoning/textDelta";
      params: {
        itemId: string;
        contentIndex: number;
        delta: string;
        turnId?: string;
      };
    };

const MAX_REASONING_PARTS = 256;

function normalizeReasoningPartIndex(rawIndex: number): number | undefined {
  if (!Number.isFinite(rawIndex)) {
    return undefined;
  }
  const index = Math.floor(rawIndex);
  if (index < 0 || index >= MAX_REASONING_PARTS) {
    return undefined;
  }
  return index;
}

/**
 * Pure reducer applying Codex `item/reasoning/*` streaming delta notifications
 * onto an `AppServerThreadReasoningEntry`.
 */
export function applyCodexReasoningDelta(
  existing: AppServerThreadReasoningEntry | undefined,
  notification: CodexReasoningDeltaNotification,
  options: {
    now: number;
    turn?: AppServerThreadTurnMetadata;
  },
): AppServerThreadReasoningEntry {
  // Finalized or deferred reasoning entries must not be mutated by late or replayed deltas.
  if (existing?.status === "completed" || existing?.bodyDeferred) {
    return existing;
  }

  const base: AppServerThreadReasoningEntry = existing ?? {
    type: "reasoning",
    id: notification.params.itemId,
    createdAt: options.now,
    status: "in_progress",
    summary: [],
    content: [],
    ...(options.turn ? { turn: options.turn } : {}),
  };

  if (notification.method === "item/reasoning/summaryPartAdded") {
    const index = normalizeReasoningPartIndex(notification.params.summaryIndex);
    if (index === undefined) {
      return existing ?? base;
    }
    if (existing && index < existing.summary.length) {
      return existing;
    }
    const summary = [...base.summary];
    while (summary.length <= index) {
      summary.push("");
    }
    return {
      ...base,
      status: base.status ?? "in_progress",
      summary,
      ...(options.turn && !base.turn ? { turn: options.turn } : {}),
    };
  }

  if (notification.method === "item/reasoning/summaryTextDelta") {
    const index = normalizeReasoningPartIndex(notification.params.summaryIndex);
    if (index === undefined) {
      return existing ?? base;
    }
    if (existing && notification.params.delta.length === 0 && index < existing.summary.length) {
      return existing;
    }
    const summary = [...base.summary];
    while (summary.length <= index) {
      summary.push("");
    }
    summary[index] = `${summary[index] ?? ""}${notification.params.delta}`;
    return {
      ...base,
      status: base.status ?? "in_progress",
      summary,
      ...(options.turn && !base.turn ? { turn: options.turn } : {}),
    };
  }

  const index = normalizeReasoningPartIndex(notification.params.contentIndex);
  if (index === undefined) {
    return existing ?? base;
  }
  if (existing && notification.params.delta.length === 0 && index < existing.content.length) {
    return existing;
  }
  const content = [...base.content];
  while (content.length <= index) {
    content.push("");
  }
  content[index] = `${content[index] ?? ""}${notification.params.delta}`;
  return {
    ...base,
    status: base.status ?? "in_progress",
    content,
    ...(options.turn && !base.turn ? { turn: options.turn } : {}),
  };
}
