import { isDeepStrictEqual } from "node:util";
import type { AppServerThreadEntry, AppServerThreadReplay } from "@pwragent/shared/contracts/normalized-app-server";
import { inferAcpReplayTurns } from "./acp-session-normalizer.js";

/** Compare the visible conversation and tool payloads in replay order.
 * Provider ACP replay can synthesize row identities and receipt times.
 * Local prompt times are durable and must still agree. */
export function sameAcpVisibleHistory(original: AppServerThreadReplay, candidate: AppServerThreadReplay): boolean {
  if (original.entries.length !== candidate.entries.length) return false;
  const originalEntries = inferAcpReplayTurns({ ...original, threadStatus: "idle" }).entries;
  const candidateEntries = inferAcpReplayTurns({ ...candidate, threadStatus: "idle" }).entries;
  return originalEntries.every((entry, index) => isDeepStrictEqual(
    normalizeArchiveValue(entryShape(entry)),
    normalizeArchiveValue(entryShape(candidateEntries[index]!)),
  ));
}

function entryShape(entry: AppServerThreadEntry): Record<string, unknown> {
  const {
    id: _id, createdAt: _createdAt, completedAt: _completedAt, durationMs: _durationMs,
    turn, ...visible
  } = entry as Record<string, unknown>;
  return {
    ...visible,
    ...(entry.type === "message" && entry.role === "user" ? { createdAt: entry.createdAt } : {}),
    ...(turn && typeof turn === "object" && "status" in turn ? { turn: turn.status } : {}),
  };
}

/** Match the JSON snapshot's handling of optional fields at every depth. */
function normalizeArchiveValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeArchiveValue(item ?? null));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .filter(([, field]) => field !== undefined)
      .map(([key, field]) => [key, normalizeArchiveValue(field)]));
  }
  return value;
}
