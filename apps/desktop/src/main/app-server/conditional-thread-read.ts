import { createHash } from "node:crypto";
import type {
  AppServerReadThreadResponse,
  AppServerThreadEntry,
  ThreadReplayPrefixCheckpoint,
} from "@pwragent/shared/contracts/normalized-app-server";

const MAX_KNOWN_PREFIX_CHECKPOINTS = 4;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/;

function isInProgressEntry(entry: AppServerThreadEntry): boolean {
  if (entry.type === "activity" || entry.type === "reasoning" || entry.type === "review") {
    return entry.status === "in_progress";
  }
  return false;
}

function selectPrefixCheckpointCounts(entries: readonly AppServerThreadEntry[]): number[] {
  const length = entries.length;
  if (length === 0) return [];
  const counts = new Set<number>([length]);
  // Always guard the last entry so streaming updates or final-entry edits
  // resend 1 entry even if an earlier turn left an unsettled in_progress row.
  if (length > 1) {
    counts.add(length - 1);
  }
  const lastTurnId = entries[length - 1]?.turn?.id;
  let firstLastTurnIndex = -1;
  if (lastTurnId) {
    firstLastTurnIndex = entries.findIndex((entry) => entry.turn?.id === lastTurnId);
    if (firstLastTurnIndex > 0) {
      counts.add(firstLastTurnIndex);
    }
  }
  let firstInProgress = -1;
  if (firstLastTurnIndex >= 0) {
    for (let index = firstLastTurnIndex; index < length; index += 1) {
      if (isInProgressEntry(entries[index]!)) {
        firstInProgress = index;
        break;
      }
    }
  }
  if (firstInProgress < 0) {
    firstInProgress = entries.findIndex(isInProgressEntry);
  }
  if (firstInProgress > 0 && counts.size < MAX_KNOWN_PREFIX_CHECKPOINTS) {
    counts.add(firstInProgress);
  }
  return [...counts].sort((left, right) => left - right);
}

function sanitizeKnownPrefixes(
  knownPrefixes: readonly ThreadReplayPrefixCheckpoint[] | undefined,
  entries: readonly AppServerThreadEntry[],
): Map<number, ThreadReplayPrefixCheckpoint> {
  const candidates = new Map<number, ThreadReplayPrefixCheckpoint>();
  if (!Array.isArray(knownPrefixes) || knownPrefixes.length === 0 || entries.length === 0) {
    return candidates;
  }
  for (const candidate of knownPrefixes) {
    if (candidates.size >= MAX_KNOWN_PREFIX_CHECKPOINTS) break;
    if (!candidate || typeof candidate !== "object") continue;
    const { count, lastEntryId, hash } = candidate;
    if (
      !Number.isSafeInteger(count)
      || count <= 0
      || count > entries.length
      || typeof lastEntryId !== "string"
      || lastEntryId.length === 0
      || typeof hash !== "string"
      || !SHA256_HEX_RE.test(hash)
      || candidates.has(count)
    ) {
      continue;
    }
    if (entries[count - 1]?.id !== lastEntryId) continue;
    candidates.set(count, { count, lastEntryId, hash });
  }
  return candidates;
}

function evaluateReplayPrefixes(
  entries: readonly AppServerThreadEntry[],
  knownPrefixes: readonly ThreadReplayPrefixCheckpoint[] | undefined,
): {
  entriesHash: string;
  checkpoints?: ThreadReplayPrefixCheckpoint[];
  matched?: { count: number; hash: string };
} {
  const checkpointCounts = new Set(selectPrefixCheckpointCounts(entries));
  const candidates = sanitizeKnownPrefixes(knownPrefixes, entries);
  const hash = createHash("sha256");
  const checkpoints: ThreadReplayPrefixCheckpoint[] = [];
  let matched: { count: number; hash: string } | undefined;
  let finalDigest: string | undefined;

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    const serialized = JSON.stringify(entry);
    hash.update(`${serialized.length}:`);
    hash.update(serialized);
    hash.update("\n");
    const count = index + 1;
    const isLast = count === entries.length;
    const needCheckpoint = checkpointCounts.has(count);
    const candidate = candidates.get(count);
    if (!isLast && !needCheckpoint && !candidate) continue;
    const digest = isLast ? hash.digest("hex") : hash.copy().digest("hex");
    if (isLast) {
      finalDigest = digest;
    }
    if (needCheckpoint) {
      checkpoints.push({ count, lastEntryId: entry.id, hash: digest });
    }
    if (candidate && candidate.hash === digest) {
      matched = { count, hash: digest };
    }
  }
  return {
    entriesHash: finalDigest ?? hash.digest("hex"),
    ...(checkpoints.length > 0 ? { checkpoints } : {}),
    ...(matched ? { matched } : {}),
  };
}

/**
 * Revalidate the whole page, including pending input and accounting. No owner
 * replay cache is retained. Only a viewer holding this exact page can opt in.
 * This reduces repeated catch-up reads without trusting navigation timestamps
 * as proof that a transcript (or an approval request) has not changed.
 *
 * When a transcript display page (`replay.messages.length === 0`) changes only
 * after a viewer-confirmed entry prefix, send only the changed suffix plus
 * fresh metadata (pending input, status, pagination, display).
 */
export function conditionalThreadRead(
  response: AppServerReadThreadResponse,
  knownRevision: string | undefined,
  knownPrefixes?: readonly ThreadReplayPrefixCheckpoint[],
): AppServerReadThreadResponse {
  if (knownRevision === undefined) return response;
  const supportsPrefixDelta = response.replay.messages.length === 0 && response.replay.entries.length > 0;
  if (!supportsPrefixDelta) {
    const revision = createHash("sha256").update(JSON.stringify({
      ...response,
      fetchedAt: undefined,
      readDurationMs: undefined,
      replayRevision: undefined,
      replayPrefixCheckpoints: undefined,
      replayDelta: undefined,
      unchanged: undefined,
    })).digest("hex");
    if (revision === knownRevision) {
      return {
        backend: response.backend,
        threadId: response.threadId,
        fetchedAt: response.fetchedAt,
        readDurationMs: response.readDurationMs,
        replayRevision: revision,
        unchanged: true,
        replay: {
          entries: [],
          messages: [],
          pagination: { supportsPagination: false, hasPreviousPage: false },
        },
      };
    }
    return { ...response, replayRevision: revision };
  }

  // Stream-hash entries once to compute both the full-page revision and prefix
  // checkpoints without allocating a second whole-response JSON string.
  const { entriesHash, checkpoints, matched } = evaluateReplayPrefixes(response.replay.entries, knownPrefixes);
  const revision = createHash("sha256").update(JSON.stringify({
    ...response,
    fetchedAt: undefined,
    readDurationMs: undefined,
    replayRevision: undefined,
    replayPrefixCheckpoints: undefined,
    replayDelta: undefined,
    unchanged: undefined,
    replay: {
      ...response.replay,
      entries: entriesHash,
    },
  })).digest("hex");
  if (revision === knownRevision) {
    return {
      backend: response.backend,
      threadId: response.threadId,
      fetchedAt: response.fetchedAt,
      readDurationMs: response.readDurationMs,
      replayRevision: revision,
      unchanged: true,
      replay: {
        entries: [],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
      },
    };
  }
  if (matched) {
    return {
      ...response,
      replayRevision: revision,
      ...(checkpoints ? { replayPrefixCheckpoints: checkpoints } : {}),
      replayDelta: {
        preservedPrefixCount: matched.count,
        prefixHash: matched.hash,
      },
      replay: {
        ...response.replay,
        entries: response.replay.entries.slice(matched.count),
      },
    };
  }
  return {
    ...response,
    replayRevision: revision,
    ...(checkpoints ? { replayPrefixCheckpoints: checkpoints } : {}),
  };
}
