import { buildOwnedComposerScopeKey, parseOwnedComposerScopeKey } from "@pwragent/shared/composer-scope";
import type { ComposerDraftStorage } from "@pwragent/owner-core/composer-draft-storage";
import type {
  ComposerDraftLifecycle,
  ComposerDraftRecoveryCandidate,
  ComposerDraftSnapshotRecord,
  ListComposerDraftRecoveryCandidatesRequest,
  SaveComposerDraftRequest,
} from "@pwragent/shared/contracts/composer-drafts";
import type { NavigationLaunchpadDraft } from "@pwragent/shared/contracts/navigation";
import type { StateDb } from "./state-db.js";

type DraftLatestRow = {
  scope_key: string;
  scope_kind: string;
  status: string;
  updated_at: number;
  payload: string;
};

type DraftJournalRow = DraftLatestRow & {
  id: number;
  content_hash: string;
  char_count: number;
  created_at: number;
};

const DEFAULT_RECOVERY_LIMIT = 20;
const DEFAULT_SENT_LIMIT = 100;
const MAX_SENT_LIMIT = 200;
const MAX_RECOVERY_LIMIT = 50;
const RECOVERABLE_STATUSES = new Set<ComposerDraftLifecycle>([
  "unsent",
  "abandoned",
]);

export class ComposerDraftRecoveryStore implements ComposerDraftStorage {
  constructor(private readonly stateDb: StateDb) {}

  /** One explicit startup migration; unknown or conflicting histories are never reassigned. */
  migrateKnownOwnerScopes(): number {
    const db = this.stateDb.raw;
    const rows = db.prepare("SELECT scope_key, payload FROM composer_draft_latest WHERE scope_kind = 'thread'")
      .all() as Array<{ scope_key: string; payload: string }>;
    const candidates = rows.filter((row) => {
      if (parseOwnedComposerScopeKey(row.scope_key)) return false;
      try {
        const draft = JSON.parse(row.payload) as ComposerDraftSnapshotRecord;
        if (!draft.threadOwner) return false;
        const scopeKey = buildOwnedComposerScopeKey(draft.threadOwner);
        return !db.prepare("SELECT 1 FROM composer_draft_latest WHERE scope_key = ? UNION ALL SELECT 1 FROM composer_draft_journal WHERE scope_key = ? LIMIT 1")
          .get(scopeKey, scopeKey);
      } catch { return false; }
    });
    if (candidates.length === 0) return 0;
    return db.transaction(() => {
      let migrated = 0;
      for (const candidate of candidates) {
        const current = db.prepare("SELECT payload FROM composer_draft_latest WHERE scope_key = ?")
          .get(candidate.scope_key) as { payload: string } | undefined;
        if (!current || current.payload !== candidate.payload) continue;
        const draft = JSON.parse(current.payload) as ComposerDraftSnapshotRecord;
        const owner = draft.threadOwner!;
        const scopeKey = buildOwnedComposerScopeKey(owner);
        // Even a cleared/sent destination proves this owner already used the new scope.
        // An older legacy record must not resurrect itself over that history.
        if (db.prepare("SELECT 1 FROM composer_draft_latest WHERE scope_key = ? UNION ALL SELECT 1 FROM composer_draft_journal WHERE scope_key = ? LIMIT 1")
          .get(scopeKey, scopeKey)) continue;
        db.prepare("UPDATE composer_draft_latest SET scope_key = ?, payload = ? WHERE scope_key = ?")
          .run(scopeKey, JSON.stringify({ ...draft, scopeKey }), candidate.scope_key);
        const journal = db.prepare("SELECT id, payload FROM composer_draft_journal WHERE scope_key = ?")
          .all(candidate.scope_key) as Array<{ id: number; payload: string }>;
        for (const entry of journal) {
          let record: ComposerDraftSnapshotRecord;
          try { record = JSON.parse(entry.payload) as ComposerDraftSnapshotRecord; } catch { continue; }
          if (!record.threadOwner) continue;
          let recordScope: string;
          try { recordScope = buildOwnedComposerScopeKey(record.threadOwner); } catch { continue; }
          if (recordScope !== scopeKey) continue;
          db.prepare("UPDATE composer_draft_journal SET scope_key = ?, payload = ? WHERE id = ?")
            .run(scopeKey, JSON.stringify({ ...record, scopeKey }), entry.id);
        }
        migrated += 1;
      }
      return migrated;
    })();
  }

  /** Import viewer-local legacy input once; a destination history always wins. */
  migrateLegacyLaunchpadDrafts(): number {
    const db = this.stateDb.raw;
    const rows = db.prepare("SELECT directory_path, payload FROM directory_launchpads")
      .all() as Array<{ directory_path: string; payload: string }>;
    const hasHistory = (scopeKey: string) => Boolean(db.prepare(
      "SELECT 1 FROM composer_draft_latest WHERE scope_key = ? UNION ALL SELECT 1 FROM composer_draft_journal WHERE scope_key = ? LIMIT 1",
    ).get(scopeKey, scopeKey));
    const candidates = rows.flatMap((row) => {
      try {
        const launchpad = JSON.parse(row.payload) as NavigationLaunchpadDraft;
        if (launchpad.directoryKey !== row.directory_path || typeof launchpad.prompt !== "string") return [];
        const scopeKey = `launchpad:${launchpad.directoryKey}`;
        if (hasHistory(scopeKey) || (!launchpad.prompt.trim() && !launchpad.imageAttachments?.length && !launchpad.fileAttachments?.length)) return [];
        const draft = normalizeDraftRecord({ scopeKey, scopeKind: "launchpad", backend: launchpad.backend,
          directoryKey: launchpad.directoryKey, directoryPath: launchpad.directoryPath, text: launchpad.prompt,
          textFormat: "canonical-markdown",
          imageAttachments: launchpad.imageAttachments ?? [], fileAttachments: launchpad.fileAttachments ?? [], skillTokens: [],
          status: "unsent", createdAt: launchpad.createdAt, updatedAt: launchpad.updatedAt, contentHash: "", charCount: launchpad.prompt.length });
        return [draft];
      } catch { return []; }
    });
    if (!candidates.length) return 0;
    return db.transaction(() => {
      let migrated = 0;
      for (const draft of candidates) {
        if (hasHistory(draft.scopeKey)) continue;
        db.prepare("INSERT INTO composer_draft_latest(scope_key, scope_kind, status, updated_at, payload) VALUES (?, ?, ?, ?, ?)")
          .run(draft.scopeKey, draft.scopeKind, draft.status, draft.updatedAt, JSON.stringify(draft));
        // A journal marker prevents a cleared imported draft from returning on restart.
        this.insertJournalDraft(draft);
        migrated += 1;
      }
      return migrated;
    })();
  }

  save(request: SaveComposerDraftRequest): ComposerDraftSnapshotRecord {
    const draft = normalizeDraftRecord(request.draft);
    const db = this.stateDb.raw;

    db.transaction(() => {
      if (draft.status === "unsent") {
        db.prepare(
          `INSERT INTO composer_draft_latest(
             scope_key, scope_kind, status, updated_at, payload
           )
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(scope_key) DO UPDATE SET
             scope_kind = excluded.scope_kind,
             status = excluded.status,
             updated_at = excluded.updated_at,
             payload = excluded.payload`,
        ).run(
          draft.scopeKey,
          draft.scopeKind,
          draft.status,
          draft.updatedAt,
          JSON.stringify(draft),
        );
      } else {
        db.prepare("DELETE FROM composer_draft_latest WHERE scope_key = ?").run(
          draft.scopeKey,
        );
      }

      if (request.recordHistory) {
        this.insertJournalDraft(draft);
      }
    })();

    return draft;
  }

  recordHistory(
    draftRecord: ComposerDraftSnapshotRecord,
  ): ComposerDraftRecoveryCandidate {
    const draft = normalizeDraftRecord(draftRecord);
    return this.insertJournalDraft(draft);
  }

  clear(scopeKey: string): void {
    this.stateDb.raw
      .prepare("DELETE FROM composer_draft_latest WHERE scope_key = ?")
      .run(scopeKey);
  }

  listLatest(): ComposerDraftSnapshotRecord[] {
    const rows = this.stateDb.raw
      .prepare(
        `SELECT scope_key, scope_kind, status, updated_at, payload
         FROM composer_draft_latest
         ORDER BY updated_at DESC`,
      )
      .all() as DraftLatestRow[];

    return rows
      .map((row) => parseDraftPayload(row.payload))
      .filter((draft): draft is ComposerDraftSnapshotRecord => Boolean(draft));
  }

  /**
   * Sent messages, newest first. The journal keeps one row per scope and
   * text, so the same text sent again in one thread is one row with its
   * latest time. Read-only.
   */
  listSent(options: {
    /** Distinct messages (text and chips) to return. */
    limit?: number;
    /** Only these threads' and launchpad directories' messages. */
    scope?: { threads: readonly { backend: string; threadId: string }[]; directoryKeys: readonly string[] };
  } = {}): ComposerDraftSnapshotRecord[] {
    const limit = options.limit !== undefined && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(MAX_SENT_LIMIT, Math.floor(options.limit)))
      : DEFAULT_SENT_LIMIT;
    const threads = options.scope
      ? new Set(options.scope.threads.map(({ backend, threadId }) => `${backend}\u0000${threadId}`))
      : undefined;
    const directories = options.scope
      ? new Set(options.scope.directoryKeys.map(trimDirectoryKey))
      : undefined;
    const inScope = (draft: ComposerDraftSnapshotRecord) => !threads || !directories || (
      draft.scopeKind === "launchpad"
        ? draft.directoryKey !== undefined && directories.has(trimDirectoryKey(draft.directoryKey))
        : draft.backend !== undefined && draft.threadId !== undefined
          && threads.has(`${draft.backend}\u0000${draft.threadId}`)
    );
    // Newest first, reading past rows outside the scope, until `limit`
    // distinct messages are found. The journal is capped, so this is
    // bounded even when the scope matches nothing.
    const statement = this.stateDb.raw.prepare(
      `SELECT payload FROM composer_draft_journal
       WHERE status = 'sent'
       ORDER BY updated_at DESC, id DESC`,
    );
    const seen = new Set<string>();
    const drafts: ComposerDraftSnapshotRecord[] = [];
    for (const row of statement.iterate() as Iterable<{ payload: string }>) {
      const draft = parseDraftPayload(row.payload);
      if (draft?.status !== "sent" || !inScope(draft)) continue;
      drafts.push(draft);
      seen.add(sentMessageKey(draft));
      if (seen.size >= limit) break;
    }
    return drafts;
  }

  listUnsentProjectDraftKeys(): string[] {
    const rows = this.stateDb.raw.prepare(
      "SELECT scope_key FROM composer_draft_latest WHERE status = 'unsent' AND scope_kind = 'launchpad' AND scope_key GLOB 'launchpad:directory:*'",
    ).all() as Array<{ scope_key: string }>;
    return rows.map(({ scope_key }) => scope_key.slice("launchpad:".length));
  }

  listCandidatesWithProjectAliases(
    request: ListComposerDraftRecoveryCandidatesRequest = {},
    verifiedProjectAliases: readonly string[],
  ): ComposerDraftRecoveryCandidate[] {
    const candidates = this.listCandidates(request);
    if (!verifiedProjectAliases.length) return candidates;
    const getLatest = this.stateDb.raw.prepare(
      "SELECT payload FROM composer_draft_latest WHERE scope_key = ? AND status = 'unsent'",
    );
    const alternateDrafts = verifiedProjectAliases.flatMap((key) => {
      const row = getLatest.get(`launchpad:${key}`) as { payload: string } | undefined;
      const draft = row && parseDraftPayload(row.payload);
      return draft && (!request.backend || draft.backend === request.backend) ? [draft] : [];
    }).sort((left, right) => right.updatedAt - left.updatedAt);
    if (!alternateDrafts.length) return candidates;
    const currentDraft = candidates.find((draft) => draft.status === "unsent" && draft.journalId === undefined);
    return [
      ...(currentDraft ? [currentDraft] : []),
      ...alternateDrafts,
      ...candidates.filter((draft) => draft !== currentDraft),
    ].slice(0, clampLimit(request.limit));
  }

  listCandidates(
    request: ListComposerDraftRecoveryCandidatesRequest = {},
  ): ComposerDraftRecoveryCandidate[] {
    const limit = clampLimit(request.limit);
    const scopeKeys = getRequestedScopeKeys(request);
    const scopeKeyParams = getScopeKeyParams(scopeKeys);
    const includeUnsent = request.includeUnsent === false ? 0 : 1;
    const latestLimit = Math.max(limit * 2, limit);
    const journalLimit = Math.max(limit * 4, limit);
    const latestRows =
      request.includeUnsent === false
        ? []
        : scopeKeys.length > 0
        ? (this.stateDb.raw
            .prepare(
              `SELECT scope_key, scope_kind, status, updated_at, payload
               FROM composer_draft_latest
               WHERE
                 (? IS NOT NULL AND scope_key = ?)
                 OR (? IS NOT NULL AND scope_key = ?)
                 OR (? IS NOT NULL AND scope_key = ?)
               ORDER BY updated_at DESC
               LIMIT ?`,
            )
            .all(...scopeKeyParams, latestLimit) as DraftLatestRow[])
        : (this.stateDb.raw
            .prepare(
              `SELECT scope_key, scope_kind, status, updated_at, payload
               FROM composer_draft_latest
               ORDER BY updated_at DESC
               LIMIT ?`,
            )
            .all(latestLimit) as DraftLatestRow[]);
    const journalRows =
      scopeKeys.length > 0
        ? (this.stateDb.raw
            .prepare(
              `SELECT id, scope_key, scope_kind, status, content_hash, char_count,
                      created_at, updated_at, payload
               FROM composer_draft_journal
               WHERE (? OR status <> 'unsent') AND (
                 (? IS NOT NULL AND scope_key = ?)
                 OR (? IS NOT NULL AND scope_key = ?)
                 OR (? IS NOT NULL AND scope_key = ?)
               )
               ORDER BY updated_at DESC, id DESC
               LIMIT ?`,
            )
            .all(includeUnsent, ...scopeKeyParams, journalLimit) as DraftJournalRow[])
        : (this.stateDb.raw
            .prepare(
              `SELECT id, scope_key, scope_kind, status, content_hash, char_count,
                      created_at, updated_at, payload
               FROM composer_draft_journal
               WHERE (? OR status <> 'unsent')
               ORDER BY updated_at DESC, id DESC
               LIMIT ?`,
            )
            .all(includeUnsent, journalLimit) as DraftJournalRow[]);

    const candidates: ComposerDraftRecoveryCandidate[] = [];
    for (const row of latestRows) {
      const draft = parseDraftPayload(row.payload);
      if (draft) {
        candidates.push({ ...draft });
      }
    }
    for (const row of journalRows) {
      const draft = parseDraftPayload(row.payload);
      if (draft) {
        candidates.push({ ...draft, journalId: row.id });
      }
    }

    const seen = new Set<string>();
    return candidates
      .filter((candidate) => matchesRecoveryRequest(candidate, request))
      .filter((candidate) => {
        if (!isRecoverable(candidate, request.includeSent)) {
          return false;
        }
        const key = `${candidate.scopeKey}:${candidate.status}:${candidate.contentHash}`;
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      })
      .sort((left, right) => {
        const leftScore = scoreCandidate(left, request);
        const rightScore = scoreCandidate(right, request);
        if (leftScore !== rightScore) {
          return rightScore - leftScore;
        }
        return right.updatedAt - left.updatedAt;
      })
      .slice(0, limit);
  }

  private insertJournalDraft(
    snapshot: ComposerDraftSnapshotRecord,
  ): ComposerDraftRecoveryCandidate {
    const { tokenMiserSend: _heldSend, ...draft } = snapshot;
    const db = this.stateDb.raw;
    const previousRow = draft.status === "unsent" ? db
      .prepare(
        `SELECT id, scope_key, scope_kind, status, content_hash, char_count,
                created_at, updated_at, payload
         FROM composer_draft_journal
         WHERE scope_key = ? AND status IN ('unsent', 'abandoned')
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`,
      )
      .get(draft.scopeKey) as DraftJournalRow | undefined : undefined;
    const previousDraft = previousRow
      ? parseDraftPayload(previousRow.payload)
      : undefined;
    if (shouldReplacePreviousUnsentDraft(previousDraft, draft)) {
      db.prepare(
        `DELETE FROM composer_draft_journal
         WHERE scope_key = ? AND content_hash = ? AND status = ? AND id <> ?`,
      ).run(draft.scopeKey, draft.contentHash, draft.status, previousRow!.id);
      db.prepare(
        `UPDATE composer_draft_journal
         SET scope_kind = ?,
             status = ?,
             content_hash = ?,
             char_count = ?,
             updated_at = ?,
             payload = ?
         WHERE id = ?`,
      ).run(
        draft.scopeKind,
        draft.status,
        draft.contentHash,
        draft.charCount,
        draft.updatedAt,
        JSON.stringify(draft),
        previousRow!.id,
      );
      return { ...draft, journalId: previousRow!.id };
    }

    db.prepare(
      `INSERT INTO composer_draft_journal(
         scope_key, scope_kind, status, content_hash, char_count,
         created_at, updated_at, payload
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope_key, content_hash, status) DO UPDATE SET
         scope_kind = excluded.scope_kind,
         char_count = excluded.char_count,
         updated_at = excluded.updated_at,
         payload = excluded.payload`,
    ).run(
      draft.scopeKey,
      draft.scopeKind,
      draft.status,
      draft.contentHash,
      draft.charCount,
      draft.createdAt,
      draft.updatedAt,
      JSON.stringify(draft),
    );

    const row = db
      .prepare(
        `SELECT id, payload
         FROM composer_draft_journal
         WHERE scope_key = ? AND content_hash = ? AND status = ?`,
      )
      .get(draft.scopeKey, draft.contentHash, draft.status) as
      | { id: number; payload: string }
      | undefined;
    const persisted = row ? parseDraftPayload(row.payload) : draft;
    return { ...(persisted ?? draft), journalId: row?.id };
  }
}

/** `directory:/src/app/` and `directory:/src/app` are one directory. */
function trimDirectoryKey(key: string): string {
  return key.length > 1 ? key.replace(/[\\/]+$/, "") : key;
}

/** Two sends are one Recent message when their text and chips match. */
function sentMessageKey(draft: ComposerDraftSnapshotRecord): string {
  return JSON.stringify([
    draft.text.trim(),
    draft.skillTokens.map((token) => [token.index, token.kind ?? "", token.name, token.path ?? ""]),
  ]);
}

function normalizeDraftRecord(
  draft: ComposerDraftSnapshotRecord,
): ComposerDraftSnapshotRecord {
  if (!draft || typeof draft !== "object") {
    throw new Error("Invalid composer draft record");
  }
  const now = Date.now();
  const text = typeof draft.text === "string" ? draft.text : "";
  if (!draft.scopeKey || !draft.scopeKind) {
    throw new Error("Composer draft record requires a scope");
  }
  return {
    ...draft,
    text,
    createdAt: Number.isFinite(draft.createdAt) ? draft.createdAt : now,
    updatedAt: Number.isFinite(draft.updatedAt) ? draft.updatedAt : now,
    charCount: text.length,
    contentHash: draft.contentHash || hashDraftContent(draft),
    imageAttachments: Array.isArray(draft.imageAttachments)
      ? draft.imageAttachments
      : [],
    fileAttachments: Array.isArray(draft.fileAttachments)
      ? draft.fileAttachments
      : undefined,
    skillTokens: Array.isArray(draft.skillTokens) ? draft.skillTokens : [],
  };
}

function parseDraftPayload(
  payload: string,
): ComposerDraftSnapshotRecord | undefined {
  try {
    const parsed = JSON.parse(payload) as ComposerDraftSnapshotRecord;
    return normalizeDraftRecord(parsed);
  } catch {
    return undefined;
  }
}

function hashDraftContent(draft: Pick<ComposerDraftSnapshotRecord, "text">): string {
  let hash = 5381;
  for (let index = 0; index < draft.text.length; index += 1) {
    hash = (hash * 33) ^ draft.text.charCodeAt(index);
  }
  return `h${(hash >>> 0).toString(36)}`;
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_RECOVERY_LIMIT;
  }
  return Math.max(1, Math.min(MAX_RECOVERY_LIMIT, Math.floor(limit)));
}

function isRecoverable(
  candidate: ComposerDraftRecoveryCandidate,
  includeSent = false,
): boolean {
  if (candidate.status === "sent") {
    return includeSent;
  }
  return RECOVERABLE_STATUSES.has(candidate.status);
}

function matchesRecoveryRequest(
  candidate: ComposerDraftRecoveryCandidate,
  request: ListComposerDraftRecoveryCandidatesRequest,
): boolean {
  if (request.backend && candidate.backend !== request.backend) {
    return false;
  }
  if (request.scopeKey && candidate.scopeKey === request.scopeKey) {
    return true;
  }
  if (request.threadId && candidate.threadId === request.threadId) {
    return true;
  }
  if (request.directoryKey && candidate.directoryKey === request.directoryKey) {
    return true;
  }
  return !request.scopeKey && !request.threadId && !request.directoryKey;
}

function getRequestedScopeKeys(
  request: ListComposerDraftRecoveryCandidatesRequest,
): string[] {
  const scopeKeys = new Set<string>();
  if (request.scopeKey) {
    scopeKeys.add(request.scopeKey);
  }
  if (request.backend && request.threadId) {
    scopeKeys.add(`thread:${request.backend}:${request.threadId}`);
  }
  if (request.directoryKey) {
    scopeKeys.add(`launchpad:${request.directoryKey}`);
  }
  return [...scopeKeys];
}

function getScopeKeyParams(scopeKeys: string[]): Array<string | null> {
  const [first = null, second = null, third = null] = scopeKeys;
  return [first, first, second, second, third, third];
}

function scoreCandidate(
  candidate: ComposerDraftRecoveryCandidate,
  request: ListComposerDraftRecoveryCandidatesRequest,
): number {
  let score = 0;
  if (request.scopeKey && candidate.scopeKey === request.scopeKey) {
    score += 100;
  }
  if (request.threadId && candidate.threadId === request.threadId) {
    score += 60;
  }
  if (request.directoryKey && candidate.directoryKey === request.directoryKey) {
    score += 40;
  }
  if (candidate.status === "unsent") {
    score += 20;
  }
  if (candidate.status === "sent") {
    score -= 10;
  }
  return score;
}

function shouldReplacePreviousUnsentDraft(
  previous: ComposerDraftSnapshotRecord | undefined,
  next: ComposerDraftSnapshotRecord,
): boolean {
  if (previous?.status !== "unsent" || next.status !== "unsent") {
    return false;
  }
  if (previous.scopeKey !== next.scopeKey) {
    return false;
  }
  const previousText = previous.text.trimEnd();
  const nextText = next.text.trimEnd();
  // `startsWith` already implies next is at least as long, so no length
  // comparison is needed — and a STRICT one was the bug this replaced. Both
  // sides are `trimEnd`ed, so the moment an operator types a space the trimmed
  // texts are equal, strict growth is false, and the entry gets inserted as a
  // new row instead of collapsing. That made the journal grow by one row per
  // WORD typed: a sentence with fourteen spaces left fifteen near-identical
  // rows, each a prefix of the next.
  //
  // Equal trimmed text is deliberately replaced rather than skipped: it is the
  // same content re-saved (trailing whitespace only), so updating the existing
  // row in place is exactly right and keeps one row per continuous edit.
  return previousText.length > 0 && nextText.startsWith(previousText);
}
