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

/** Persistence order can differ from terminal order. On ties keep the last delivery. */
export function latestRecordedFailure(failures?: readonly ThreadTurnFailure[]): ThreadTurnFailure | undefined {
  return failures?.reduce<ThreadTurnFailure | undefined>((latest, failure) =>
    latest && latest.occurredAt > failure.occurredAt ? latest : failure, undefined);
}

export function latestReplayError(replay: AppServerThreadReplay): ThreadTurnError | undefined {
  return replay.entries.findLast((entry) => entry.turn?.error)?.turn?.error ?? replay.lastError;
}

function mergeFailure(error: ThreadTurnError, saved: ThreadTurnFailure): ThreadTurnError {
  const fallback = recordedTurnError(saved);
  const generic = error.message === MISSING_REASON || error.message === "Turn failed.";
  return threadTurnError(error.turnId, {
    message: generic ? fallback.message : error.message,
    errorCode: error.errorCode ?? fallback.errorCode,
    codexErrorInfo: error.codexErrorInfo ?? fallback.codexErrorInfo,
    httpStatusCode: error.httpStatusCode ?? fallback.httpStatusCode,
  }, error.occurredAt ?? saved.occurredAt);
}

// A provider cursor alone cannot locate a failure in the gap between
// pages. Carry the newer page's exclusive time bound on owner reads.
const FAILURE_PAGE = /^pwragent-failures-v1:(\d+):/;

export function providerReplayCursor(before?: string): string | undefined {
  return before?.replace(FAILURE_PAGE, "");
}

/** Keep a failure on its own page, after the last item of that turn. */
export function withTurnFailures(
  replay: AppServerThreadReplay, failures: readonly ThreadTurnFailure[] | undefined, before?: string,
  reconcileOnly = false,
): AppServerThreadReplay {
  if (!failures?.length) return replay;
  const byTurn = new Map(failures.map((failure) => [failure.turnId, failure]));
  const compact = replay.lastError && byTurn.get(replay.lastError.turnId);
  if (compact && replay.lastError) replay = { ...replay, lastError: mergeFailure(replay.lastError, compact) };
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
      if (saved) replacements.set(index, turnFailureEntry(mergeFailure(entry.turn.error, saved), entry.turn));
    }
  }
  // Display already injects the owner's log. Only enrich existing rows there.
  if (reconcileOnly) {
    return replacements.size
      ? { ...replay, entries: replay.entries.map((entry, index) => replacements.get(index) ?? entry) }
      : replay;
  }
  const insert = new Map<number, ThreadTurnError[]>();
  const boundary = before && FAILURE_PAGE.exec(before);
  const upper = boundary ? Number(boundary[1]) : before
    ? (replay.entries.findLast((entry) => entry.createdAt !== undefined)?.createdAt ?? 0) + 1 : Infinity;
  // An undated page defers unanchored failures to the next page. Keep
  // the incoming upper bound encodable even on the first such page.
  const lower = replay.pagination.hasPreviousPage
    ? replay.entries.find((entry) => entry.createdAt !== undefined)?.createdAt ?? Math.min(upper, Number.MAX_SAFE_INTEGER)
    : -Infinity;
  let olderFailure = false;
  // The log is bounded, the transcript is not. Visit the failures newest
  // first. A row too late for this failure is too late for every earlier one,
  // even when the provider's row timestamps are out of order.
  const ordered = [...failures].sort((a, b) => a.occurredAt - b.occurredAt);
  let cursor = replay.entries.length - 1;
  for (let i = ordered.length - 1; i >= 0; i--) {
    const failure = ordered[i]!;
    if (recorded.has(failure.turnId)) continue;
    let index = last.get(failure.turnId);
    if (index === undefined) {
      if (failure.occurredAt >= upper) continue;
      if (failure.occurredAt < lower) {
        olderFailure = true;
        continue;
      }
      while (cursor >= 0 && (replay.entries[cursor]!.createdAt ?? 0) > failure.occurredAt) cursor--;
      index = cursor;
    }
    const rows = insert.get(index) ?? [];
    rows.push(recordedTurnError(failure));
    insert.set(index, rows);
  }
  const { previousCursor } = replay.pagination;
  if (olderFailure && previousCursor && Number.isFinite(lower)) {
    replay = { ...replay, pagination: {
      ...replay.pagination, previousCursor: `pwragent-failures-v1:${lower}:${previousCursor}`,
    } };
  }
  if (!insert.size && !replacements.size) return replay;
  const entries: AppServerThreadReplay["entries"] = [];
  for (let index = -1; index < replay.entries.length; index++) {
    if (index >= 0) entries.push(replacements.get(index) ?? replay.entries[index]!);
    const rows = insert.get(index);
    if (rows) for (const error of rows.reverse()) entries.push(turnFailureEntry(error));
  }
  return { ...replay, entries };
}
