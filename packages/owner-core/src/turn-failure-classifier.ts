import type { BackendRateLimitSummary } from "@pwragent/shared/contracts/backend";
import type {
  AppServerBackendKind,
  ProviderResponseBlock,
} from "@pwragent/shared/contracts/normalized-app-server";
import { selectUsageLimitResetAt } from "@pwragent/shared/turn-recovery";
import type { TurnRecoveryFailureClassification } from "./turn-recovery-lifecycle";

export type TurnFailureClassificationInput = {
  backend: AppServerBackendKind;
  message: string;
  now: number;
  /** Optional model id active on the thread, for picking a model-scoped rate-limit window. */
  model?: string;
  /** Structured Codex `TurnError.codexErrorInfo`, when present. */
  codexErrorInfo?: unknown;
  /** Structured HTTP status code, when surfaced by the backend protocol. */
  httpStatusCode?: number;
  /** Structured backend error code or subtype (e.g. Claude SDK result subtype or JSON-RPC code). */
  errorCode?: string | number;
  /** Structured provider recovery tag from `turn/failed`. */
  recovery?: "claudeSessionGone" | "claudeSignIn" | "codexHardwareKeySignIn";
  /** Structured provider content-filter block tag from `turn/failed`. */
  block?: ProviderResponseBlock;
  /** ACP or provider-reported timed quota hold epoch ms. */
  quotaHeldUntil?: number;
  /** Explicit server-reported rate-limit reset epoch ms. */
  rateLimitResetAt?: number;
  /** Explicit server-reported retry-after delay in ms. */
  retryAfterMs?: number;
  /** Protocol-reported rate-limit summaries for this backend (never scraped from private credentials). */
  rateLimits?: readonly BackendRateLimitSummary[];
};

const CODEX_RATE_LIMIT_STRINGS = new Set([
  "usageLimitExceeded",
  "rateLimitExceeded",
]);

const CODEX_TRANSIENT_STRINGS = new Set([
  "serverOverloaded",
  "internalServerError",
  "flexUnavailable",
]);

const CODEX_NON_RETRYABLE_STRINGS = new Set([
  "contextWindowExceeded",
  "sessionBudgetExceeded",
  "cyberPolicy",
  "misalignmentPolicyViolation",
  "tooManyDenials",
  "unauthorized",
  "badRequest",
  "threadRollbackFailed",
  "sandboxError",
  "contentFilter",
]);

const CODEX_HTTP_WRAPPED_KEYS = [
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
] as const;

const NON_RETRYABLE_ERROR_CODES = new Set([
  "authentication_error",
  "permission_error",
  "invalid_request_error",
  "billing_error",
  "insufficient_credits",
  "invalid_api_key",
  "error_max_turns",
  "error_max_budget_usd",
  "error_max_structured_output_retries",
  "refusal",
  "max_tokens",
  "content_filter",
  "context_length_exceeded",
]);

const RATE_LIMIT_ERROR_CODES = new Set([
  "rate_limit_error",
  "rate_limit_exceeded",
  "usage_limit_exceeded",
  "quota_exceeded",
  "too_many_requests",
]);

const TRANSIENT_ERROR_CODES = new Set([
  "overloaded_error",
  "api_error",
  "server_error",
  "service_unavailable",
  "internal_server_error",
  "gateway_timeout",
  "bad_gateway",
  "timeout",
  "connection_error",
]);

/**
 * Non-retryable patterns checked BEFORE rate-limit/transient heuristics so
 * auth, billing, permission, policy, and user-cancelled errors never auto-retry.
 */
const NON_RETRYABLE_MESSAGE_PATTERNS: readonly RegExp[] = [
  // Authentication / credentials
  /\b(unauthorized|unauthenticated|authentication\s+(failed|error|required)|invalid[_\s]+api[_\s]+key|expired\s+(token|session|credentials)|re-?authenticate|sign\s+in\s+again|hardware\s+key)\b/i,
  /\bhttp\s*401\b|\bstatus(?:\s+code)?[:=\s]+401\b|\b401\s+unauthorized\b/i,
  // Billing / hard credit exhaustion / spending limits
  /\b(credit\s+balance(?:\s+is)?\s+(?:too\s+low|exhausted)|insufficient\s+(?:credits?|funds?|balance)|billing\s+(?:error|limit|disabled|required)|payment\s+required|spending\s+limit|budget\s+exceeded|spend\s+limit|upgrade\s+your\s+plan\s+to\s+enable)\b/i,
  /\bhttp\s*402\b|\bstatus(?:\s+code)?[:=\s]+402\b|\b402\s+payment\b/i,
  // Permissions / forbidden / policy / content filter
  /\b(permission\s+denied|permission_error|access\s+denied|forbidden|content[_\s]filter|safety\s+filter|policy\s+violation|declined\s+the\s+request|rejected\s+too\s+many\s+approval\s+requests)\b/i,
  /\bhttp\s*403\b|\bstatus(?:\s+code)?[:=\s]+403\b|\b403\s+forbidden\b/i,
  // User cancellation
  /\b(cancell?ed\s+by\s+(?:the\s+)?user|user\s+cancell?ed|turn\s+was\s+cancell?ed|interrupted\s+by\s+(?:the\s+)?user|aborted\s+by\s+(?:the\s+)?user)\b/i,
  // Permanent request / model / context / session failures
  /\b(invalid_request_error|bad\s+request|context\s+(?:length|window)\s+exceeded|maximum\s+context\s+length|model\s+(?:not\s+found|does\s+not\s+exist)|no\s+longer\s+has\s+this\s+conversation|output\s+token\s+limit|maximum\s+number\s+of\s+turns)\b/i,
  /\bhttp\s*(?:400|404|422)\b|\bstatus(?:\s+code)?[:=\s]+(?:400|404|422)\b/i,
];

const RATE_LIMIT_MESSAGE_PATTERNS: readonly RegExp[] = [
  /\b(rate[_\s-]?limit(?:ed|s|\s+exceeded|\s+reached)?|usage[_\s-]?limit(?:ed|s|\s+exceeded|\s+reached)?|hit\s+your\s+(?:\w+\s+)?limit|quota\s+(?:exceeded|reached|exhausted|limit)|individual\s+quota|too\s+many\s+requests|resource[_\s-]?exhausted)\b/i,
  /\bhttp\s*429\b|\bstatus(?:\s+code)?[:=\s]+429\b|\bjson-rpc\s+error\s*\(429\)|\b429\s+too\s+many\s+requests\b/i,
];

const TRANSIENT_MESSAGE_PATTERNS: readonly RegExp[] = [
  /\b(overloaded(?:_error)?|server\s+(?:is\s+)?(?:overloaded|busy)|temporarily\s+unavailable|service\s+unavailable|bad\s+gateway|gateway\s+timeout|internal\s+server\s+error|upstream\s+(?:error|timeout|unavailable|connect\s+error)|high\s+demand|try\s+again\s+later)\b/i,
  /\b(econnreset|econnrefused|etimedout|epipe|ehostunreach|enetunreach|eai_again|socket\s+hang\s+up|network\s+(?:error|timeout|drop)|fetch\s+failed|stream\s+disconnected|connection\s+(?:reset|closed|dropped|timed\s+out|refused|terminated)|request\s+timed\s+out|broken\s+pipe|unexpected\s+eof|tls\s+handshake)\b/i,
  /\bhttp\s*(?:408|500|502|503|504|520|521|522|523|524|529)\b|\bstatus(?:\s+code)?[:=\s]+(?:408|500|502|503|504|520|521|522|523|524|529)\b|\b(?:500|502|503|504|529)\s+(?:internal\s+server\s+error|bad\s+gateway|service\s+unavailable|gateway\s+timeout|overloaded)\b/i,
];

const DURATION_UNITS_MS: Record<string, number> = {
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
};

const MAX_CLASSIFIER_SCAN_CHARS = 4_096;
const HEAD_CLASSIFIER_SCAN_CHARS = 3_072;
const TAIL_CLASSIFIER_SCAN_CHARS = 1_024;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Bounds message-heuristic regex scanning to O(1) characters so huge HTML error
 * pages or stack dumps cannot cause multi-millisecond scans on turn failures,
 * while preserving both the opening error headline and any trailing reason.
 */
function boundedScanText(message: string): string {
  if (message.length <= MAX_CLASSIFIER_SCAN_CHARS) return message;
  return `${message.slice(0, HEAD_CLASSIFIER_SCAN_CHARS)}\n${message.slice(-TAIL_CLASSIFIER_SCAN_CHARS)}`;
}

/**
 * Extracts a retry-after duration from common provider text phrasing such as
 * `"Resets in 1h 23m."`, `"Try again in 45 seconds"`, or `"retry after 30s"`.
 */
export function parseRetryAfterDurationMs(message: string): number | undefined {
  const sample = boundedScanText(message);
  const match =
    /(?:resets?\s+in|try\s+again\s+in|retry\s+(?:after|in))\s+((?:\d{1,6}\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])\s*){1,6})/i.exec(
      sample,
    );
  if (!match?.[1]) return undefined;
  let totalMs = 0;
  for (const [, amountRaw, unitRaw] of match[1].matchAll(
    /(\d{1,6})\s*(days?|hours?|hrs?|minutes?|mins?|seconds?|secs?|[dhms])/gi,
  )) {
    const unitMs = DURATION_UNITS_MS[unitRaw!.toLowerCase()];
    if (!unitMs) continue;
    totalMs += Number(amountRaw) * unitMs;
  }
  return totalMs > 0 && Number.isFinite(totalMs) ? totalMs : undefined;
}

function classifyHttpStatus(status: number): "rate-limit" | "transient-error" | "non-retryable" | undefined {
  if (!Number.isFinite(status)) return undefined;
  if (status === 429) return "rate-limit";
  if (status === 408 || (status >= 500 && status <= 599)) return "transient-error";
  if (status >= 400 && status < 500) return "non-retryable";
  return undefined;
}

function classifyCodexErrorInfo(
  codexErrorInfo: unknown,
): { kind: "rate-limit" | "transient-error" | "non-retryable"; reason: string } | undefined {
  if (typeof codexErrorInfo === "string") {
    if (CODEX_NON_RETRYABLE_STRINGS.has(codexErrorInfo)) {
      return { kind: "non-retryable", reason: codexErrorInfo };
    }
    if (CODEX_RATE_LIMIT_STRINGS.has(codexErrorInfo)) {
      return { kind: "rate-limit", reason: codexErrorInfo };
    }
    if (CODEX_TRANSIENT_STRINGS.has(codexErrorInfo)) {
      return { kind: "transient-error", reason: codexErrorInfo };
    }
    return undefined;
  }

  const record = asRecord(codexErrorInfo);
  if (!record) return undefined;

  if ("activeTurnNotSteerable" in record || "contentFilter" in record) {
    return { kind: "non-retryable", reason: "contentFilter" in record ? "contentFilter" : "activeTurnNotSteerable" };
  }

  for (const key of CODEX_HTTP_WRAPPED_KEYS) {
    if (!(key in record)) continue;
    const payload = asRecord(record[key]);
    const status = typeof payload?.httpStatusCode === "number" ? payload.httpStatusCode : undefined;
    if (status !== undefined) {
      const byStatus = classifyHttpStatus(status);
      if (byStatus) return { kind: byStatus, reason: `${key} (HTTP ${status})` };
    }
    // Disconnected or failed HTTP connection without a 4xx status is transient.
    return { kind: "transient-error", reason: key };
  }

  return undefined;
}

function resolveRateLimitResult(
  input: TurnFailureClassificationInput,
  reason: string,
): Extract<TurnRecoveryFailureClassification, { kind: "rate-limit" }> {
  const explicitReset = [input.rateLimitResetAt, input.quotaHeldUntil].find(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value) && value > input.now,
  );
  const fromProtocolLimits = explicitReset ?? selectUsageLimitResetAt({
    rateLimits: input.rateLimits,
    now: input.now,
    model: input.model,
  });
  const retryAfterMs =
    input.retryAfterMs !== undefined && Number.isFinite(input.retryAfterMs) && input.retryAfterMs > 0
      ? input.retryAfterMs
      : fromProtocolLimits === undefined
        ? parseRetryAfterDurationMs(input.message)
        : undefined;

  return {
    kind: "rate-limit",
    message: input.message,
    reason,
    ...(fromProtocolLimits !== undefined ? { resetAt: fromProtocolLimits } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

/**
 * Classifies a failed agent turn into `rate-limit`, `transient-error`, or
 * `non-retryable` using structured protocol fields first and bounded message
 * heuristics second. Unknown errors fail safe to `non-retryable`.
 */
export function classifyTurnFailure(
  input: TurnFailureClassificationInput,
): TurnRecoveryFailureClassification {
  const message = input.message.trim() || "Turn failed.";

  // 1. Explicit non-retryable structured tags always win.
  if (input.recovery) {
    return { kind: "non-retryable", message, reason: input.recovery };
  }
  if (input.block) {
    return { kind: "non-retryable", message, reason: input.block };
  }

  // 2. Structured Codex error info.
  const codex = classifyCodexErrorInfo(input.codexErrorInfo);
  if (codex) {
    if (codex.kind === "rate-limit") {
      return resolveRateLimitResult(input, "Provider rate limit reached");
    }
    if (codex.kind === "transient-error") {
      return {
        kind: "transient-error",
        message,
        reason: "Temporary provider or connection error",
        ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
      };
    }
    return { kind: "non-retryable", message, reason: codex.reason };
  }

  // 3. Structured non-retryable HTTP/error codes always win before rate-limit timestamps.
  if (input.httpStatusCode !== undefined) {
    const byStatus = classifyHttpStatus(input.httpStatusCode);
    if (byStatus === "non-retryable") {
      return { kind: "non-retryable", message, reason: `HTTP ${input.httpStatusCode}` };
    }
  }
  if (typeof input.errorCode === "string" && input.errorCode.trim()) {
    const normalized = input.errorCode.trim().toLowerCase();
    if (NON_RETRYABLE_ERROR_CODES.has(normalized)) {
      return { kind: "non-retryable", message, reason: normalized };
    }
  } else if (typeof input.errorCode === "number") {
    const byCode = classifyHttpStatus(input.errorCode);
    if (byCode === "non-retryable") {
      return { kind: "non-retryable", message, reason: `Error ${input.errorCode}` };
    }
  }

  // 4. Explicit ACP/provider timed quota hold or structured rate-limit reset
  //    (e.g. Claude `rate_limit_event` with `status === "rejected"`).
  if (
    (typeof input.quotaHeldUntil === "number"
      && Number.isFinite(input.quotaHeldUntil)
      && input.quotaHeldUntil > 0)
    || (typeof input.rateLimitResetAt === "number"
      && Number.isFinite(input.rateLimitResetAt)
      && input.rateLimitResetAt > 0)
  ) {
    return resolveRateLimitResult(input, "Provider usage limit reached");
  }

  // 5. Structured retryable HTTP status code.
  if (input.httpStatusCode !== undefined) {
    const byStatus = classifyHttpStatus(input.httpStatusCode);
    if (byStatus === "rate-limit") {
      return resolveRateLimitResult(input, "Provider rate limit reached (HTTP 429)");
    }
    if (byStatus === "transient-error") {
      return {
        kind: "transient-error",
        message,
        reason: `Temporary provider error (HTTP ${input.httpStatusCode})`,
        ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
      };
    }
  }

  // 6. Structured retryable error code / Claude subtype.
  if (typeof input.errorCode === "string" && input.errorCode.trim()) {
    const normalized = input.errorCode.trim().toLowerCase();
    if (RATE_LIMIT_ERROR_CODES.has(normalized)) {
      return resolveRateLimitResult(input, "Provider rate limit reached");
    }
    if (TRANSIENT_ERROR_CODES.has(normalized)) {
      return {
        kind: "transient-error",
        message,
        reason: "Temporary provider error",
        ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
      };
    }
  } else if (typeof input.errorCode === "number") {
    const byCode = classifyHttpStatus(input.errorCode);
    if (byCode === "rate-limit") {
      return resolveRateLimitResult(input, "Provider rate limit reached (429)");
    }
    if (byCode === "transient-error") {
      return {
        kind: "transient-error",
        message,
        reason: `Temporary provider error (${input.errorCode})`,
        ...(input.retryAfterMs !== undefined ? { retryAfterMs: input.retryAfterMs } : {}),
      };
    }
  }

  // 7. Non-retryable message heuristics BEFORE retryable heuristics.
  const scanText = boundedScanText(message);
  for (const pattern of NON_RETRYABLE_MESSAGE_PATTERNS) {
    if (pattern.test(scanText)) {
      return { kind: "non-retryable", message };
    }
  }

  // 8. Rate-limit message heuristics.
  for (const pattern of RATE_LIMIT_MESSAGE_PATTERNS) {
    if (pattern.test(scanText)) {
      return resolveRateLimitResult(input, "Provider rate limit reached");
    }
  }

  // 9. Transient error message heuristics.
  for (const pattern of TRANSIENT_MESSAGE_PATTERNS) {
    if (pattern.test(scanText)) {
      const retryAfterMs = input.retryAfterMs ?? parseRetryAfterDurationMs(scanText);
      return {
        kind: "transient-error",
        message,
        reason: "Temporary provider or connection error",
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      };
    }
  }

  // 10. Fail-safe default: unknown errors are not auto-retried.
  return { kind: "non-retryable", message };
}
