export type MainProcessErrorOrigin =
  | "uncaughtException"
  | "unhandledRejection";

export type MainProcessErrorKind = "disk-full" | "unexpected";

export interface MainProcessErrorEvent {
  /** Stable key used to coalesce repeated bursts of the same failure. */
  fingerprint: string;
  /** Process-level handler that captured the error. */
  origin: MainProcessErrorOrigin;
  /** Classified failure category for tailored operator copy. */
  kind: MainProcessErrorKind;
  /** Error name (for example, "Error" or "TypeError"). */
  name: string;
  /** Sanitized, bounded error message. */
  message: string;
  /** Optional OS or SQLite error code (for example, "ENOSPC"). */
  code?: string;
  /** Bounded stack trace for clipboard diagnostics. */
  stack?: string;
  /** ISO timestamp of the latest occurrence. */
  occurredAt: string;
  /** Total occurrences observed for this fingerprint in this process. */
  count: number;
}
