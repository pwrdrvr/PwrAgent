import type { AppServerNotification, AppServerThreadActivityEntry, AppServerThreadReplay, AppServerThreadTurnMetadata } from "./contracts/normalized-app-server";
import { detectProviderResponseBlock } from "./provider-response-block";
import type { ThreadTurnFailure } from "./contracts/navigation";

export type ThreadTurnError = {
  turnId: string;
  message: string;
  category: "refusal" | "error";
  occurredAt?: number;
  errorCode?: string | number;
  codexErrorInfo?: string;
  httpStatusCode?: number;
};

function errorCodeValue(value: unknown): string | number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && value.length <= 128) return value.trim();
  return undefined;
}

const MISSING_REASON = "The backend failed the turn without reporting a reason.";

/** Reconstruct only public scalar error fields, including on peer ingress. */
export function threadTurnError(turnId: string, error: {
  message: string;
  errorCode?: unknown;
  codexErrorInfo?: unknown;
  httpStatusCode?: unknown;
}, occurredAt?: number): ThreadTurnError {
  const info = error.codexErrorInfo;
  const variant = typeof info === "object" && info !== null ? Object.keys(info)[0] : info;
  const codexErrorInfo = typeof variant === "string" && variant.length <= 128 ? variant.trim() : undefined;
  const errorCode = errorCodeValue(error.errorCode) ?? detectProviderResponseBlock(error) ?? codexErrorInfo;
  const details = typeof info === "object" && info !== null && codexErrorInfo
    ? (info as Record<string, unknown>)[codexErrorInfo] : undefined;
  const httpStatusCode = error.httpStatusCode
    ?? (details && typeof details === "object" && "httpStatusCode" in details ? details.httpStatusCode : undefined);
  const refusal = [errorCode, codexErrorInfo].some((value) =>
    typeof value === "string" && /^(cyber_?policy|content_?filter|safety_?policy|refusal)$/i.test(value));
  return {
    turnId,
    category: refusal ? "refusal" : "error",
    message: typeof error.message === "string" && error.message.trim()
      ? error.message.trim() : MISSING_REASON,
    ...(Number.isFinite(occurredAt) ? { occurredAt } : {}),
    ...(errorCode !== undefined ? { errorCode } : {}),
    ...(codexErrorInfo ? { codexErrorInfo } : {}),
    ...(typeof httpStatusCode === "number" && Number.isFinite(httpStatusCode) ? { httpStatusCode } : {}),
  };
}

export function terminalTurnError(notification: AppServerNotification, now: number): ThreadTurnError | undefined {
  if (notification.method !== "turn/failed") return undefined;
  const { turnId, turn } = (notification as Extract<AppServerNotification, { method: "turn/failed" }>).params;
  return threadTurnError(turnId, turn?.error ?? { message: "" }, turn?.completedAt ?? now);
}

export function describeTurnError(error: ThreadTurnError): string {
  const parts = [error.category, error.errorCode,
    error.codexErrorInfo !== error.errorCode ? error.codexErrorInfo : undefined,
    error.httpStatusCode && `HTTP ${error.httpStatusCode}`];
  const message = error.message.replace(/\s+/g, " ");
  return `[${parts.filter((part) => part !== undefined).join(" ")}] ${message.length > 512 ? message.slice(0, 511) + "…" : message}`;
}

export function turnFailureEntry(error: ThreadTurnError, turn?: AppServerThreadTurnMetadata): AppServerThreadActivityEntry {
  const id = `turn-failed:${error.turnId}`;
  return {
    id, type: "activity", status: "failed", tone: "warning", summary: "Turn failed",
    createdAt: error.occurredAt,
    turn: { ...turn, id: error.turnId, status: "failed", completedAt: error.occurredAt, error },
    details: [{ id: `${id}:detail`, kind: "read", label: error.message, status: "failed" }],
  };
}

/** Overlay-only failures (including older owners) may have no provider entry. */
export function recordedTurnError(failure: ThreadTurnFailure): ThreadTurnError {
  return threadTurnError(failure.turnId, { ...failure, message: failure.error }, failure.occurredAt);
}

export function latestReplayError(replay: AppServerThreadReplay): ThreadTurnError | undefined {
  return replay.entries.findLast((entry) => entry.turn?.error)?.turn?.error ?? replay.lastError;
}

/** Keep a failure on its own page, after the last item of that turn. */
export function withTurnFailures(
  replay: AppServerThreadReplay, failures: readonly ThreadTurnFailure[] | undefined, before?: string,
): AppServerThreadReplay {
  if (!failures?.length) return replay;
  const byTurn = new Map(failures.map((failure) => [failure.turnId, failure]));
  const last = new Map<string, number>();
  const replacements = new Map<number, AppServerThreadActivityEntry>();
  const recorded = new Set<string>();
  for (const [index, entry] of replay.entries.entries()) {
    if (!entry.turn) continue;
    last.set(entry.turn.id, index);
    if (entry.turn.error) {
      recorded.add(entry.turn.id);
      // A compact history may have lost the reason after the live event.
      const saved = byTurn.get(entry.turn.id);
      if (saved && (entry.turn.error.message === MISSING_REASON || entry.turn.error.message === "Turn failed.")) {
        replacements.set(index, turnFailureEntry(recordedTurnError(saved), entry.turn));
      }
    }
  }
  const insert = new Map<number, ThreadTurnError[]>();
  for (const failure of failures) {
    if (recorded.has(failure.turnId)) continue;
    let index = last.get(failure.turnId);
    if (index === undefined) {
      if (before) continue;
      // A turn may fail before the provider records even a user message.
      const first = replay.entries[0];
      if (replay.pagination.hasPreviousPage && first && failure.occurredAt < (first.createdAt ?? Infinity)) continue;
      index = replay.entries.findLastIndex((entry) => (entry.createdAt ?? 0) <= failure.occurredAt);
    }
    const rows = insert.get(index) ?? [];
    rows.push(recordedTurnError(failure));
    insert.set(index, rows);
  }
  if (!insert.size && !replacements.size) return replay;
  const entries: AppServerThreadReplay["entries"] = [];
  for (let index = -1; index < replay.entries.length; index++) {
    if (index >= 0) entries.push(replacements.get(index) ?? replay.entries[index]!);
    for (const error of insert.get(index) ?? []) entries.push(turnFailureEntry(error));
  }
  return { ...replay, entries };
}
