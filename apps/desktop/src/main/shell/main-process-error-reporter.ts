import type {
  MainProcessErrorEvent,
  MainProcessErrorKind,
  MainProcessErrorOrigin,
} from "../../shared/main-process-error";

const MAX_NAME_CHARS = 80;
const MAX_MESSAGE_CHARS = 1_000;
const MAX_STACK_CHARS = 4_000;
const MAX_FINGERPRINT_CHARS = 256;

const DEFAULT_COOLDOWN_MS = 5_000;
const DEFAULT_WINDOW_MS = 10_000;
const DEFAULT_MAX_EVENTS_PER_WINDOW = 10;
const DEFAULT_MAX_FINGERPRINTS = 32;

const DISK_FULL_CODES = new Set(["ENOSPC", "EDQUOT", "SQLITE_FULL"]);
const DISK_FULL_PATTERN =
  /\b(?:ENOSPC|EDQUOT|SQLITE_FULL)\b|no space left on device|disk quota exceeded|database or disk is full/i;

export interface ExtractedMainProcessError {
  name: string;
  message: string;
  code?: string;
  stack?: string;
  diskFullCause?: boolean;
}

function safeReadString(value: unknown, maxChars: number): string | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  // Bound scanning/slicing so multi-MB error payloads stay O(maxChars) in CPU and memory.
  if (value.length <= maxChars * 2) {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1)}…`;
  }
  const scanLimit = Math.min(value.length, maxChars * 4);
  let start = 0;
  while (start < scanLimit && value.charCodeAt(start) <= 32) {
    start += 1;
  }
  if (start >= scanLimit) return undefined;
  const end = Math.min(value.length, start + maxChars + 1);
  const window = value.slice(start, end);
  if (end === value.length) {
    const trimmed = window.trimEnd();
    if (!trimmed) return undefined;
    return trimmed.length <= maxChars ? trimmed : `${trimmed.slice(0, maxChars - 1)}…`;
  }
  const prefix = window.slice(0, maxChars - 1).trimEnd();
  return prefix ? `${prefix}…` : undefined;
}

function readErrorCode(value: unknown, depth = 0): string | undefined {
  if (depth > 3 || !value || typeof value !== "object") return undefined;
  try {
    const record = value as { code?: unknown; cause?: unknown };
    const code = safeReadString(record.code, 64);
    if (code) return code;
    if (record.cause !== undefined && record.cause !== value) {
      return readErrorCode(record.cause, depth + 1);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function hasDiskFullCause(value: unknown, depth = 0): boolean {
  if (depth > 3 || !value || typeof value !== "object") return false;
  try {
    const record = value as { code?: unknown; message?: unknown; cause?: unknown };
    if (depth > 0) {
      const code = safeReadString(record.code, 64);
      if (code && DISK_FULL_CODES.has(code.toUpperCase())) return true;
      const message = safeReadString(record.message, MAX_MESSAGE_CHARS);
      if (message && DISK_FULL_PATTERN.test(message)) return true;
    }
    if (record.cause !== undefined && record.cause !== value) {
      return hasDiskFullCause(record.cause, depth + 1);
    }
  } catch {
    return false;
  }
  return false;
}

export function extractMainProcessError(error: unknown): ExtractedMainProcessError {
  try {
    if (error instanceof Error) {
      const name = safeReadString(error.name, MAX_NAME_CHARS) ?? "Error";
      const message = safeReadString(error.message, MAX_MESSAGE_CHARS) ?? name;
      const code = readErrorCode(error);
      const stack = safeReadString(error.stack, MAX_STACK_CHARS);
      const diskFullCause = hasDiskFullCause(error);
      return {
        name,
        message,
        ...(code ? { code } : {}),
        ...(stack ? { stack } : {}),
        ...(diskFullCause ? { diskFullCause: true } : {}),
      };
    }
    if (error && typeof error === "object") {
      const record = error as { name?: unknown; message?: unknown; stack?: unknown };
      const name = safeReadString(record.name, MAX_NAME_CHARS) ?? "Error";
      const message = safeReadString(record.message, MAX_MESSAGE_CHARS) ?? safeStringify(error);
      const code = readErrorCode(error);
      const stack = safeReadString(record.stack, MAX_STACK_CHARS);
      const diskFullCause = hasDiskFullCause(error);
      return {
        name,
        message,
        ...(code ? { code } : {}),
        ...(stack ? { stack } : {}),
        ...(diskFullCause ? { diskFullCause: true } : {}),
      };
    }
    return {
      name: "Error",
      message: safeReadString(String(error), MAX_MESSAGE_CHARS) ?? "Unknown error",
    };
  } catch {
    return {
      name: "Error",
      message: "Unexpected error",
    };
  }
}

function safeStringify(value: unknown): string {
  try {
    const text = String(value);
    if (text && text !== "[object Object]") {
      return safeReadString(text, MAX_MESSAGE_CHARS) ?? "Unexpected error";
    }
    return safeReadString(JSON.stringify(value), MAX_MESSAGE_CHARS) ?? "Unexpected error";
  } catch {
    return "Unexpected error";
  }
}

export function classifyMainProcessError(
  details: ExtractedMainProcessError,
): MainProcessErrorKind {
  if (details.code && DISK_FULL_CODES.has(details.code.toUpperCase())) {
    return "disk-full";
  }
  if (details.diskFullCause || DISK_FULL_PATTERN.test(details.message)) {
    return "disk-full";
  }
  return "unexpected";
}

function firstStackFrame(stack: string | undefined): string {
  if (!stack) return "";
  for (const rawLine of stack.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("at ")) return line;
  }
  return "";
}

export function fingerprintMainProcessError(
  kind: MainProcessErrorKind,
  details: ExtractedMainProcessError,
): string {
  if (kind === "disk-full") return "disk-full";
  const firstLine = details.message.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const frame = firstStackFrame(details.stack);
  const raw = [details.name, details.code ?? "", firstLine, frame]
    .filter(Boolean)
    .join("|");
  return raw.length <= MAX_FINGERPRINT_CHARS
    ? raw
    : raw.slice(0, MAX_FINGERPRINT_CHARS);
}

export interface MainProcessErrorReporterOptions {
  emit: (event: MainProcessErrorEvent) => void;
  now?: () => number;
  cooldownMs?: number;
  windowMs?: number;
  maxEventsPerWindow?: number;
  maxFingerprints?: number;
}

interface FingerprintRecord {
  count: number;
  lastEmittedAt: number;
}

/**
 * Classifies, deduplicates, and rate-limits process-level main errors before
 * forwarding them to local renderer windows as non-blocking toasts.
 *
 * Guarantees:
 * - Re-entrant throws inside `emit` never recurse or escape.
 * - Repeated identical failures within `cooldownMs` coalesce without spamming.
 * - Distinct-message error storms are bounded by `maxEventsPerWindow`.
 * - Bounded memory (`maxFingerprints` LRU).
 */
export class MainProcessErrorReporter {
  private readonly emit: (event: MainProcessErrorEvent) => void;
  private readonly now: () => number;
  private readonly cooldownMs: number;
  private readonly windowMs: number;
  private readonly maxEventsPerWindow: number;
  private readonly maxFingerprints: number;
  private readonly fingerprints = new Map<string, FingerprintRecord>();
  private readonly emittedTimestamps: number[] = [];
  private reporting = false;

  constructor(options: MainProcessErrorReporterOptions) {
    this.emit = options.emit;
    this.now = options.now ?? Date.now;
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxEventsPerWindow = options.maxEventsPerWindow ?? DEFAULT_MAX_EVENTS_PER_WINDOW;
    this.maxFingerprints = options.maxFingerprints ?? DEFAULT_MAX_FINGERPRINTS;
  }

  report(
    origin: MainProcessErrorOrigin,
    error: unknown,
  ): MainProcessErrorEvent | undefined {
    if (this.reporting) return undefined;
    this.reporting = true;
    try {
      const details = extractMainProcessError(error);
      const kind = classifyMainProcessError(details);
      // Stray unhandled promise rejections have historically been log-only;
      // only elevate them to a toast for actionable disk-full failures.
      if (origin === "unhandledRejection" && kind !== "disk-full") {
        return undefined;
      }
      const fingerprint = fingerprintMainProcessError(kind, details);
      const now = this.now();
      // Drop expired timestamps and any future-dated entries left behind by a
      // wall-clock rollback before evaluating cooldown/window gates so backward
      // clock jumps never leave stale future timestamps or mute error toasts.
      while (
        this.emittedTimestamps.length > 0
        && this.emittedTimestamps[this.emittedTimestamps.length - 1]! > now
      ) {
        this.emittedTimestamps.pop();
      }
      while (
        this.emittedTimestamps.length > 0
        && now - this.emittedTimestamps[0]! >= this.windowMs
      ) {
        this.emittedTimestamps.shift();
      }

      const existing = this.fingerprints.get(fingerprint);
      const count = (existing?.count ?? 0) + 1;
      // Refresh LRU position.
      if (existing) {
        this.fingerprints.delete(fingerprint);
      } else if (this.fingerprints.size >= this.maxFingerprints) {
        const oldestKey = this.fingerprints.keys().next().value;
        if (oldestKey !== undefined) this.fingerprints.delete(oldestKey);
      }

      const elapsed = existing ? now - existing.lastEmittedAt : Infinity;
      if (existing && elapsed >= 0 && elapsed < this.cooldownMs) {
        this.fingerprints.set(fingerprint, { count, lastEmittedAt: existing.lastEmittedAt });
        return undefined;
      }

      if (this.emittedTimestamps.length >= this.maxEventsPerWindow) {
        this.fingerprints.set(fingerprint, {
          count,
          lastEmittedAt: existing?.lastEmittedAt ?? -Infinity,
        });
        return undefined;
      }

      this.fingerprints.set(fingerprint, { count, lastEmittedAt: now });
      this.emittedTimestamps.push(now);

      const event: MainProcessErrorEvent = {
        fingerprint,
        origin,
        kind,
        name: details.name,
        message: details.message,
        ...(details.code ? { code: details.code } : {}),
        ...(details.stack ? { stack: details.stack } : {}),
        occurredAt: new Date(now).toISOString(),
        count,
      };
      try {
        this.emit(event);
      } catch {
        // Never allow a broken IPC sink to throw back out of uncaughtException.
      }
      return event;
    } finally {
      this.reporting = false;
    }
  }
}
