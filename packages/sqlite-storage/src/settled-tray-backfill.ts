import type BetterSqlite3 from "better-sqlite3";
import { buildThreadIdentityKey, isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";

export const SETTLED_TRAY_DESCENDANTS_BACKFILLED_META_KEY = "settled_tray_descendants_backfilled_v1";

type RawThreadRow = {
  thread_id: string;
  payload: string;
};

type ParsedThreadOverlay = {
  threadKey: string;
  payload: Record<string, unknown>;
  backend?: string;
  threadId?: string;
  settledAt?: number;
  pinnedRank?: string;
  parentThreadId?: string;
  parentThreadBackend?: string;
  parentThreadInstanceId?: string;
  archived: boolean;
};

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseRow(row: RawThreadRow): ParsedThreadOverlay | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.payload);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const payload = parsed as Record<string, unknown>;
  const backend = nonEmptyString(payload.backend);
  const threadId = nonEmptyString(payload.threadId);
  const settledAt = finiteNumber(payload.settledAt);
  const pinnedRank = nonEmptyString(payload.pinnedRank);
  const parentThreadId = nonEmptyString(payload.parentThreadId);
  const parentThreadBackend = nonEmptyString(payload.parentThreadBackend);
  const parentThreadInstanceId = nonEmptyString(payload.parentThreadInstanceId);
  const archived = finiteNumber(payload.archiveTombstonedAt) !== undefined
    || finiteNumber(payload.archiveRetentionStartedAt) !== undefined;
  return {
    threadKey: row.thread_id,
    payload,
    backend,
    threadId,
    settledAt,
    pinnedRank,
    parentThreadId,
    parentThreadBackend,
    parentThreadInstanceId,
    archived,
  };
}

/**
 * One-time idempotent backfill for profiles upgraded from versions where
 * settling a parent thread stored `settledAt` only on the parent. Copies the
 * nearest settled local ancestor's `settledAt` onto each live (non-archived)
 * local descendant missing `settledAt` in one transaction, so existing settled
 * sub-threads can hibernate, show Unsettle, and stay settled if unlinked.
 */
export function ensureSettledTrayDescendantsBackfilled(db: BetterSqlite3.Database): void {
  const alreadyDone = db.prepare("SELECT value FROM meta WHERE key = ?")
    .get(SETTLED_TRAY_DESCENDANTS_BACKFILLED_META_KEY) as { value?: string } | undefined;
  if (alreadyDone?.value === "1") return;

  const hasSettled = db.prepare(
    "SELECT 1 FROM threads WHERE json_valid(payload) AND json_extract(payload, '$.settledAt') IS NOT NULL LIMIT 1",
  ).get();
  if (!hasSettled) {
    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, '1')")
      .run(SETTLED_TRAY_DESCENDANTS_BACKFILLED_META_KEY);
    return;
  }

  db.transaction(() => {
    const recheck = db.prepare("SELECT value FROM meta WHERE key = ?")
      .get(SETTLED_TRAY_DESCENDANTS_BACKFILLED_META_KEY) as { value?: string } | undefined;
    if (recheck?.value === "1") return;

    const rows = db.prepare(
      `SELECT thread_id, payload FROM threads
       WHERE json_valid(payload)
         AND (json_extract(payload, '$.settledAt') IS NOT NULL
           OR json_extract(payload, '$.parentThreadId') IS NOT NULL)`,
    ).all() as RawThreadRow[];

    const parsed: ParsedThreadOverlay[] = [];
    const byIdentity = new Map<string, ParsedThreadOverlay>();
    const uniqueById = new Map<string, ParsedThreadOverlay | null>();

    for (const raw of rows) {
      const entry = parseRow(raw);
      if (!entry || !entry.backend || !entry.threadId || !isAppServerBackendKind(entry.backend)) continue;
      parsed.push(entry);
      const idKey = buildThreadIdentityKey(entry.backend, entry.threadId);
      byIdentity.set(idKey, entry);
      const existing = uniqueById.get(entry.threadId);
      if (existing === undefined) uniqueById.set(entry.threadId, entry);
      else if (existing !== entry) uniqueById.set(entry.threadId, null);
    }

    const resolveParent = (entry: ParsedThreadOverlay): ParsedThreadOverlay | undefined => {
      if (!entry.parentThreadId || entry.parentThreadInstanceId) return undefined;
      const parentBackend = entry.parentThreadBackend ?? entry.backend;
      if (parentBackend && isAppServerBackendKind(parentBackend)) {
        const direct = byIdentity.get(buildThreadIdentityKey(parentBackend, entry.parentThreadId));
        if (direct || entry.parentThreadBackend) return direct;
      }
      return uniqueById.get(entry.parentThreadId) ?? undefined;
    };

    const updateStmt = db.prepare(
      "UPDATE threads SET payload = ?, snoozed_until = NULL WHERE thread_id = ?",
    );

    for (const entry of parsed) {
      if (entry.archived || entry.settledAt !== undefined || !entry.parentThreadId || entry.parentThreadInstanceId) {
        continue;
      }
      let current: ParsedThreadOverlay | undefined = entry;
      const seen = new Set<ParsedThreadOverlay>([entry]);
      let ancestorSettledAt: number | undefined;
      for (let depth = 0; depth < 32; depth += 1) {
        const parent = resolveParent(current);
        if (!parent || seen.has(parent)) break;
        seen.add(parent);
        if (parent.settledAt !== undefined && parent.pinnedRank === undefined) {
          ancestorSettledAt = parent.settledAt;
          break;
        }
        current = parent;
      }
      if (ancestorSettledAt === undefined) continue;

      const nextPayload: Record<string, unknown> = { ...entry.payload, settledAt: ancestorSettledAt };
      delete nextPayload.pinnedRank;
      delete nextPayload.snoozedUntil;
      delete nextPayload.snoozedAt;
      const currentRevision = finiteNumber(nextPayload.placementRevision);
      nextPayload.placementRevision = (currentRevision ?? 0) + 1;
      updateStmt.run(JSON.stringify(nextPayload), entry.threadKey);
    }

    db.prepare("INSERT OR REPLACE INTO meta(key, value) VALUES (?, '1')")
      .run(SETTLED_TRAY_DESCENDANTS_BACKFILLED_META_KEY);
  }).immediate();
}
