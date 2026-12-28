import { MESSAGING_RETRY_AFTER_MAX_MS } from "./retry-after";

/**
 * A provider could not be reached, or answered that it is unavailable. The
 * same start may succeed later without any change to the settings.
 *
 * Adapters throw this from `start()` when they must hide the original error,
 * for example because it holds a credential URL.
 */
export class MessagingConnectionError extends Error {
  readonly transient = true;
  /** The provider asked for at least this long a wait before another start. */
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    options: { cause?: unknown; retryAfterMs?: number } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "MessagingConnectionError";
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
  }
}

const NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  "EADDRNOTAVAIL",
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);
const TIMEOUT_ERROR_NAMES: ReadonlySet<string> = new Set(["AbortError", "TimeoutError"]);
const HTTP_STATUS_FIELDS = ["status", "statusCode", "status_code", "error_code"] as const;
// Provider SDKs keep the network error under different names.
const NESTED_ERROR_FIELDS = ["cause", "original", "error"] as const;
// Bounds the walk over errors an SDK built from a response.
const MAX_ERRORS_READ = 16;

/**
 * Whether a failed adapter start is worth repeating unchanged: the network or
 * the provider was unavailable. A rejected credential, an identity mismatch, a
 * port the adapter cannot listen on, and any error this cannot read are not.
 */
export function isTransientMessagingConnectionError(error: unknown): boolean {
  const queue: unknown[] = [error];
  const seen = new Set<unknown>();
  while (queue.length > 0 && seen.size < MAX_ERRORS_READ) {
    const current = queue.shift();
    if (!isRecord(current) || seen.has(current)) continue;
    seen.add(current);
    if (current.transient === true) return true;
    // The provider's answer decides over anything nested below it.
    const status = httpStatus(current);
    if (status !== undefined) return isTransientHttpStatus(status);
    // Rate-limit errors that name their wait but not their status.
    if (typeof current.retryAfter === "number") return true;
    // A local listener failing to bind is a settings problem, not an outage.
    if (current.syscall === "listen" || current.syscall === "bind") return false;
    if (typeof current.code === "string" && NETWORK_ERROR_CODES.has(current.code)) return true;
    if (typeof current.name === "string" && TIMEOUT_ERROR_NAMES.has(current.name)) return true;
    for (const field of NESTED_ERROR_FIELDS) queue.push(current[field]);
    if (Array.isArray(current.errors)) queue.push(...current.errors.slice(0, MAX_ERRORS_READ));
  }
  return false;
}

/**
 * The wait a transient error asks for, if the provider named one. SDK errors
 * carry `retryAfter` in seconds, this package's own carry `retryAfterMs`.
 */
export function messagingConnectionRetryAfterMs(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  const waitMs = typeof error.retryAfterMs === "number"
    ? error.retryAfterMs
    : typeof error.retryAfter === "number" ? error.retryAfter * 1_000 : undefined;
  return waitMs !== undefined && Number.isFinite(waitMs) && waitMs > 0
    ? Math.min(Math.ceil(waitMs), MESSAGING_RETRY_AFTER_MAX_MS)
    : undefined;
}

function isTransientHttpStatus(status: number): boolean {
  return status === 408 || status === 429 || (status >= 500 && status < 600);
}

function httpStatus(error: Record<string, unknown>): number | undefined {
  for (const field of HTTP_STATUS_FIELDS) {
    const value = error[field];
    if (typeof value === "number" && value >= 400 && value < 600) return value;
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
