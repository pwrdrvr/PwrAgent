import type {
  AppServerThreadActivityDetail,
  AppServerThreadActivityStatus,
  AppServerThreadImageGenerationDetail,
  AppServerThreadImagePart,
  AppServerThreadReasoningEntry,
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
 */
export function buildCodexSleepDetail(
  item: Record<string, unknown>,
  options: {
    notificationMethod?: "item/started" | "item/completed";
  } = {},
): AppServerThreadActivityDetail {
  const itemId = readString(item, ["id", "itemId", "item_id"]) ?? "sleep";
  const durationMs = readNumber(item, ["durationMs", "duration_ms"]);
  const status: AppServerThreadActivityStatus =
    options.notificationMethod === "item/started" ? "in_progress" : "completed";
  const durationText = durationMs !== undefined ? formatDurationCompact(durationMs) : undefined;
  const label = status === "in_progress"
    ? (durationText ? `Sleeping for ${durationText}` : "Sleeping")
    : (durationText ? `Slept for ${durationText}` : "Slept");

  return {
    id: itemId,
    kind: "command",
    label,
    status,
  };
}

export function hasReasoningEntryText(
  entry: Pick<AppServerThreadReasoningEntry, "summary" | "content">,
): boolean {
  return (
    entry.summary.some((part) => part.trim().length > 0)
    || entry.content.some((part) => part.trim().length > 0)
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
  const summary = incomingSummary.length > 0
    ? incomingSummary
    : (options.existing?.summary ?? []);
  const content = incomingContent.length > 0
    ? incomingContent
    : (options.existing?.content ?? []);
  const createdAt = options.existing?.createdAt ?? options.createdAt;
  const completedAt = options.completedAt ?? options.existing?.completedAt;
  const durationMs =
    readNumber(item, ["durationMs", "duration_ms"])
    ?? (typeof createdAt === "number" && typeof completedAt === "number" && completedAt >= createdAt
      ? completedAt - createdAt
      : options.existing?.durationMs);

  return {
    type: "reasoning",
    id: itemId,
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(options.status ? { status: options.status } : {}),
    summary,
    content,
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
  // Finalized reasoning entries must not be mutated by late or replayed deltas.
  if (existing?.status === "completed") {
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
