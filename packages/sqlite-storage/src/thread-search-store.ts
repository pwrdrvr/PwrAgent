import type BetterSqlite3 from "better-sqlite3";
import {
  buildLegacyEncodedThreadIdentityKey,
  encodeLegacyThreadIdentityKey,
  normalizeThreadIdentityKey,
} from "@pwragent/shared/contracts/navigation";
import {
  type AppServerBackendKind,
  type AppServerThreadSummary,
  type LinkedDirectorySummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import { type ThreadSearchFilters, type ThreadSearchMatchReason, type ThreadSearchResult } from "@pwragent/shared/contracts/thread-search";
import { threadSearchAlternatives, threadSearchTextTerms } from "@pwragent/shared/thread-search-query";
import type { ThreadSearchProjectionSearchRequest, ThreadSearchStorage } from "@pwragent/owner-core/thread-search-storage";
import type { StateDb } from "./state-db";
import {
  buildPartialThreadSearchFtsQuery,
  buildThreadSearchFtsQuery,
  buildTypoThreadSearchFtsQuery,
} from "./thread-search-fts-query";

type ThreadSearchDocumentRow = {
  identity_key: string;
  backend: AppServerBackendKind;
  thread_id: string;
  title: string;
  title_source: AppServerThreadSummary["titleSource"] | null;
  summary: string | null;
  project_key: string | null;
  created_at: number | null;
  updated_at: number | null;
  archived_at: number | null;
  git_branch: string | null;
  model: string | null;
  linked_directories_json: string;
};

type ThreadSearchFtsRow = ThreadSearchDocumentRow & {
  rank_value?: number;
  snippet_text?: string | null;
};

type ThreadSearchProjection = ReturnType<typeof buildThreadSearchProjection>;
// A matching document returns its FTS status. Otherwise retain the observed
// document for revalidation, or undefined when the identity has no document.
type ThreadSearchProjectionCheck = 0 | 1 | string | undefined;

export class ThreadSearchStore implements ThreadSearchStorage {
  private readonly db: BetterSqlite3.Database;
  private readonly pruneCursors = new Map<string, string>();
  private currentThreadStatement?: BetterSqlite3.Statement;

  constructor(stateDb: StateDb) {
    this.db = stateDb.raw;
  }

  /** Archive-inclusive global search must not commit once per listed thread. */
  upsertThreads(threads: readonly AppServerThreadSummary[]): void {
    if (threads.length === 0) return;
    const dataVersion = this.db.pragma("data_version", { simple: true });
    // Use one read snapshot so a peer commit during preflight cannot turn a
    // later healthy row into an apparent update from the older listing.
    const checked = this.db.transaction(() => threads.map((thread) => {
      const projection = buildThreadSearchProjection(thread);
      return { projection, preflight: this.getProjectionCheck(projection) };
    })).deferred();
    const peerCommitted = dataVersion !== this.db.pragma("data_version", { simple: true });
    const changed = checked.flatMap(({ projection, preflight }) => {
      if (preflight !== 1) return [{ projection, preflight }];
      // A commit hidden by the snapshot may have changed only the FTS payload.
      // The fresh check proposes a repair only while the document still agrees.
      if (peerCommitted && this.getProjectionCheck(projection) === 0) {
        return [{ projection, preflight: 0 as const }];
      }
      return [];
    });
    if (changed.length === 0) return;
    this.db.transaction(() => {
      const updatedDocuments = new Set<string>();
      for (const { projection, preflight } of changed) {
        const { identityKey } = projection;
        if (this.writeProjection(projection, Date.now(), preflight, updatedDocuments.has(identityKey))) {
          updatedDocuments.add(identityKey);
        }
      }
    }).immediate();
  }

  private getProjectionCheck(projection: ThreadSearchProjection): ThreadSearchProjectionCheck {
    const statement = this.currentThreadStatement ??= this.db.prepare(`
      SELECT CASE WHEN
        d.backend IS @backend AND d.thread_id IS @threadId
        AND d.title IS @title AND d.title_source IS @titleSource AND d.summary IS @summary AND d.project_key IS @projectKey
        AND d.created_at IS @createdAt AND d.updated_at IS @updatedAt AND d.archived_at IS @archivedAt
        AND d.git_branch IS @gitBranch AND d.git_origin_url IS @gitOriginUrl AND d.model IS @model
        AND d.linked_directories_json IS @linkedDirectoriesJson AND d.display_json IS @displayJson
      THEN EXISTS (
          SELECT 1 FROM thread_search_fts_rows k
          JOIN thread_search_fts f ON f.rowid = k.fts_rowid
          WHERE k.identity_key = d.identity_key
            AND f.identity_key IS k.identity_key
            AND f.title IS @title AND f.summary IS COALESCE(@summary, '')
            AND f.project_key IS COALESCE(@projectKey, '')
            AND f.directory_labels IS @directoryLabels AND f.directory_paths IS @directoryPaths
            AND f.git_branch IS COALESCE(@gitBranch, '') AND f.git_origin_url IS COALESCE(@gitOriginUrl, '')
            AND f.model IS COALESCE(@model, '') AND f.backend IS @backend AND f.thread_id IS @threadIdSearchText
        )
      ELSE json_array(
        d.backend, d.thread_id, d.title, d.title_source, d.summary, d.project_key,
        d.created_at, d.updated_at, d.archived_at, d.git_branch, d.git_origin_url,
        d.model, d.linked_directories_json, d.display_json, d.indexed_at
      ) END AS projection_check
      FROM thread_search_documents d
      WHERE d.identity_key = @identityKey
    `).pluck();
    return statement.get(projection) as ThreadSearchProjectionCheck;
  }

  upsertThread(thread: AppServerThreadSummary, indexedAt = Date.now()): void {
    const projection = buildThreadSearchProjection(thread);
    const preflight = this.getProjectionCheck(projection);
    if (preflight !== 1) this.writeProjection(projection, indexedAt, preflight);
  }

  private writeProjection(
    projection: ThreadSearchProjection,
    indexedAt: number,
    preflight: ThreadSearchProjectionCheck,
    documentUpdatedInSlice = false,
  ): boolean {
    const { identityKey } = projection;
    return this.db.transaction(() => {
      // The outermost immediate transaction holds the WAL writer lock for the
      // recheck. Preserve a peer's changed or deleted document while allowing
      // multiple updates to one identity by this slice in their original order.
      const current = this.getProjectionCheck(projection);
      if (current === 1) return false;
      const repairOnly = current === 0;
      if (!repairOnly && (preflight === 0 || (!documentUpdatedInSlice && current !== preflight))) return false;

      this.deleteFtsRows(identityKey);
      if (!repairOnly) {
        this.db.prepare(
          `INSERT INTO thread_search_documents (
             identity_key, backend, thread_id, title, title_source, summary,
             project_key, created_at, updated_at, archived_at, git_branch,
             git_origin_url, model, linked_directories_json, display_json, indexed_at
           ) VALUES (
             @identityKey, @backend, @threadId, @title, @titleSource, @summary,
             @projectKey, @createdAt, @updatedAt, @archivedAt, @gitBranch,
             @gitOriginUrl, @model, @linkedDirectoriesJson, @displayJson, @indexedAt
           )
           ON CONFLICT(identity_key) DO UPDATE SET
             backend = excluded.backend,
             thread_id = excluded.thread_id,
             title = excluded.title,
             title_source = excluded.title_source,
             summary = excluded.summary,
             project_key = excluded.project_key,
             created_at = excluded.created_at,
             updated_at = excluded.updated_at,
             archived_at = excluded.archived_at,
             git_branch = excluded.git_branch,
             git_origin_url = excluded.git_origin_url,
             model = excluded.model,
             linked_directories_json = excluded.linked_directories_json,
             display_json = excluded.display_json,
             indexed_at = excluded.indexed_at`,
        ).run({ ...projection, indexedAt });
      }
      // Allocate above both stores: an older process sharing this profile can
      // still insert FTS rows without knowing the mapping table exists.
      this.db.prepare(`INSERT INTO thread_search_fts_rows (identity_key, fts_rowid)
        SELECT ?, MAX(
          COALESCE((SELECT MAX(fts_rowid) FROM thread_search_fts_rows), 0),
          COALESCE((SELECT rowid FROM thread_search_fts ORDER BY rowid DESC LIMIT 1), 0)
        ) + 1
        WHERE NOT EXISTS (SELECT 1 FROM thread_search_fts_rows WHERE identity_key = ?)
      `).run(identityKey, identityKey);
      this.db.prepare(`INSERT INTO thread_search_fts (
        rowid, identity_key, title, summary, project_key, directory_labels,
        directory_paths, git_branch, git_origin_url, model, backend, thread_id
      ) VALUES (
        (SELECT fts_rowid FROM thread_search_fts_rows WHERE identity_key = @identityKey),
        @identityKey, @title, COALESCE(@summary, ''), COALESCE(@projectKey, ''),
        @directoryLabels, @directoryPaths, COALESCE(@gitBranch, ''), COALESCE(@gitOriginUrl, ''),
        COALESCE(@model, ''), @backend, @threadIdSearchText
      )`).run(projection);
      return !repairOnly;
    }).immediate();
  }

  deleteThread(params: {
    backend: AppServerBackendKind;
    threadId: string;
  }): void {
    const identityKey = buildLegacyEncodedThreadIdentityKey(
      params.backend,
      params.threadId,
    );
    this.db.transaction(() => {
      this.deleteThreadRows(identityKey, params.backend, params.threadId);
    })();
  }

  private deleteFtsRows(identityKey: string): void {
    const mapping = this.db.prepare(`
      SELECT EXISTS (
        SELECT 1 FROM thread_search_fts f
        WHERE f.rowid = k.fts_rowid AND f.identity_key = k.identity_key
      ) AS current FROM thread_search_fts_rows k WHERE k.identity_key = ?
    `).get(identityKey) as { current: number } | undefined;
    if (mapping?.current) {
      this.db.prepare(`DELETE FROM thread_search_fts WHERE rowid = (
        SELECT fts_rowid FROM thread_search_fts_rows WHERE identity_key = ?
      )`).run(identityKey);
      return;
    }
    // Only legacy writers can invalidate a migrated mapping. Verify it before
    // deletion so a reused rowid never deletes another thread's tokens. New
    // identities skip the compatibility scan altogether.
    if (mapping || this.db.prepare("SELECT 1 FROM thread_search_documents WHERE identity_key = ?").get(identityKey)) {
      this.db.prepare("DELETE FROM thread_search_fts WHERE identity_key = ?").run(identityKey);
    }
    if (mapping) this.db.prepare("DELETE FROM thread_search_fts_rows WHERE identity_key = ?").run(identityKey);
  }

  private deleteThreadRows(identityKey: string, backend: AppServerBackendKind, threadId: string): void {
    this.db.prepare(`
      INSERT INTO thread_usage_titles (identity_key, title)
      SELECT identity_key, title FROM thread_search_documents
       WHERE identity_key = ?
         AND (
           EXISTS (
             SELECT 1 FROM thread_usage_lines
              WHERE backend = ? AND thread_id = ?
              LIMIT 1
           )
           OR EXISTS (
             SELECT 1 FROM automation_runs r
             JOIN thread_usage_lines l
               ON l.backend = r.backend
              AND l.thread_id = json_extract(r.payload, '$.backendThreadId')
            WHERE r.backend = ? AND r.thread_id = ?
            LIMIT 1
           )
         )
      ON CONFLICT(identity_key) DO UPDATE SET title = excluded.title
    `).run(
      identityKey,
      backend,
      threadId,
      backend,
      threadId,
    );
    this.deleteFtsRows(identityKey);
    this.db
      .prepare("DELETE FROM thread_search_documents WHERE identity_key = ?")
      .run(identityKey);
    this.db.prepare("DELETE FROM thread_search_fts_rows WHERE identity_key = ?").run(identityKey);
  }

  /** Explicit complete-inventory maintenance only; listings used by search are partial. */
  pruneMissingThreads(params: {
    backend?: AppServerBackendKind;
    includeArchived: boolean;
    retainedIdentityKeys: string[];
  }): void {
    const retained = new Set(params.retainedIdentityKeys.map((key) => encodeLegacyThreadIdentityKey(key) ?? key));
    const scope = JSON.stringify([params.backend ?? null, params.includeArchived]);
    const cursor = this.pruneCursors.get(scope) ?? "";
    // Read the bounded window before attempting the writer lock. A slice with
    // candidates repeats the same seek under the lock to account for peer writes.
    const select = this.db.prepare(`
      SELECT identity_key, backend, thread_id, archived_at FROM thread_search_documents
      WHERE identity_key > ? ORDER BY identity_key LIMIT 64
    `);
    const readSlice = () => {
      const rows = select.all(cursor) as Array<{
        identity_key: string; backend: AppServerBackendKind; thread_id: string; archived_at: number | null;
      }>;
      return {
        deletions: rows.filter((row) => !retained.has(row.identity_key)
          && (!params.backend || row.backend === params.backend)
          && (params.includeArchived || row.archived_at === null)),
        nextCursor: rows.length === 64 ? rows[rows.length - 1].identity_key : "",
      };
    };
    const preflight = readSlice();
    const next = preflight.deletions.length === 0 ? preflight.nextCursor : this.db.transaction(() => {
      const { deletions, nextCursor } = readSlice();
      for (const row of deletions) {
        this.deleteThreadRows(row.identity_key, row.backend, row.thread_id);
      }
      return nextCursor;
    }).immediate();
    this.pruneCursors.set(scope, next);
  }

  search(request: ThreadSearchProjectionSearchRequest): ThreadSearchResult[] {
    if (request.identityKeys?.length === 0) return [];
    const ftsQuery = buildThreadSearchFtsQuery(request.query);
    const backendClause = request.backend ? " AND d.backend = @backend" : "";
    const archivedClause = request.includeArchived ? "" : " AND d.archived_at IS NULL";
    const filterWhere = buildFilterWhereClause(request.filters);
    const scopedDocuments = request.identityKeys
      ? `FROM (SELECT DISTINCT value AS identity_key FROM json_each(@identityKeys)) keys
         CROSS JOIN thread_search_documents d ON d.identity_key = keys.identity_key`
      : "FROM thread_search_documents d";
    if (request.identityKeys) {
      filterWhere.params.identityKeys = JSON.stringify(request.identityKeys.map(encodeLegacyThreadIdentityKey));
    }

    if (!ftsQuery) {
      return this.db
        .prepare(
          `SELECT d.*
             ` + scopedDocuments + `
            WHERE 1 = 1` + backendClause + archivedClause + filterWhere.sql + `
            ORDER BY COALESCE(d.updated_at, d.created_at, 0) DESC
            LIMIT @limit`,
        )
        .all({
          backend: request.backend,
          ...filterWhere.params,
          limit: request.limit,
        })
        .map((row) => this.rowToResult(row as ThreadSearchDocumentRow, 0, null));
    }

    // Each MATCH/ranking pass must have one cursor for the whole result set. Driving
    // FTS by inventory rowid restarts its corpus statistics for every identity.
    // Membership stays in WHERE, before ranking and LIMIT.
    // Column weights match thread_search_fts column order:
    // identity_key (UNINDEXED), title, summary, project_key, directory_labels,
    // directory_paths, git_branch, git_origin_url, model, backend, thread_id.
    const ranked = this.db
      .prepare(
        `SELECT d.*,
                bm25(thread_search_fts, 0.0, 10.0, 4.0, 3.0, 2.0, 1.0, 3.0, 1.0, 1.5, 1.0, 20.0) AS rank_value,
                snippet(thread_search_fts, -1, '', '', '...', 16) AS snippet_text
           FROM thread_search_fts
           CROSS JOIN thread_search_documents d ON d.identity_key = thread_search_fts.identity_key
          WHERE thread_search_fts MATCH @query`
          + (request.identityKeys ? " AND d.identity_key IN (SELECT value FROM json_each(@identityKeys))" : "")
          + backendClause + archivedClause + filterWhere.sql + `
          ORDER BY rank_value ASC, COALESCE(d.updated_at, d.created_at, 0) DESC, thread_search_fts.rowid ASC
          LIMIT @limit`,
      );
    const runMatch = (query: string, limit: number): ThreadSearchFtsRow[] =>
      ranked.all({
        backend: request.backend,
        ...filterWhere.params,
        limit,
        query,
      }) as ThreadSearchFtsRow[];
    const toResult = (row: ThreadSearchFtsRow, relaxation = 0): ThreadSearchResult => {
      const bm25 = Math.max(0, -(row.rank_value ?? 0));
      const bm25Norm = bm25 / (1 + bm25);
      // Exact matches receive corpus-independent quality tiers plus bounded
      // BM25 so a small peer's exact title match outranks a large peer's weak
      // path or content hit. Relaxed matches remain in disjoint negative bands.
      if (relaxation === 0) {
        const match = classifyExactMetadataMatch(row, request.query);
        return this.rowToResult(row, match.tier + bm25Norm, row.snippet_text, request.query, match);
      }
      return this.rowToResult(row, bm25Norm - relaxation, row.snippet_text, request.query);
    };
    // A second process can update the index between passes. One deferred
    // read transaction keeps MATCH and its exclusions on the same snapshot.
    // Overfetch a bounded window before JS tier re-ranking so SQL LIMIT does
    // not evict higher-tier exact matches (e.g. exact titles, thread IDs, or
    // literal `#889` over bare `889`).
    const exactFetchLimit = Math.max(
      request.limit,
      Math.min(Math.max(request.limit * 8, 200), 500),
    );
    return this.db.transaction(() => {
      const exact = runMatch(ftsQuery, exactFetchLimit);
      const results = exact
        .map((row) => toResult(row))
        .sort((left, right) =>
          right.score - left.score
          || (right.updatedAt ?? right.createdAt ?? 0) - (left.updatedAt ?? left.createdAt ?? 0),
        )
        .slice(0, request.limit);
      if (results.length >= request.limit) return results;

      const correctedQuery = exact.length === 0 ? buildTypoThreadSearchFtsQuery(request.query) : undefined;
      const corrected = correctedQuery ? runMatch(correctedQuery, request.limit) : [];
      results.push(...corrected.map((row) => toResult(row, 1)));
      if (results.length >= request.limit) return results;

      const partialQuery = buildPartialThreadSearchFtsQuery(request.query);
      if (partialQuery) {
        const correctedKeys = new Set(corrected.map((row) => row.identity_key));
        // Corrected results can also match an uncorrected term. Overfetch by
        // at most the size of that band to fill the page after deduplication.
        const partial = runMatch(partialQuery, request.limit - exact.length)
          .filter((row) => !correctedKeys.has(row.identity_key))
          .slice(0, request.limit - results.length);
        results.push(...partial.map((row) => toResult(row, 2)));
      }
      return results;
    })();
  }

  private rowToResult(
    row: ThreadSearchDocumentRow,
    score: number,
    snippetText: string | null | undefined,
    query?: string,
    exactMatch?: ExactMetadataMatch,
  ): ThreadSearchResult {
    const threadIdMatch = score > 0 && queryMatchesIdentifier(query, row.thread_id);
    const confidence: ThreadSearchResult["confidence"] =
      threadIdMatch || exactMatch?.confidence === "high"
        ? "high"
        : score > 0
          ? "medium"
          : "low";
    const matchReasons: ThreadSearchMatchReason[] =
      score === 0
        ? []
        : threadIdMatch
          ? [{ kind: "thread_id_match", field: "thread_id" }]
          : exactMatch
            ? [exactMatch.reason]
            : [{ kind: "summary_match", field: "projection" }];
    return {
      backend: row.backend,
      threadId: row.thread_id,
      identityKey:
        normalizeThreadIdentityKey(row.identity_key) ?? row.identity_key,
      title: row.title,
      ...(row.title_source ? { titleSource: row.title_source } : {}),
      ...(row.summary ? { summary: row.summary } : {}),
      ...(row.project_key ? { projectKey: row.project_key } : {}),
      ...(row.created_at ? { createdAt: row.created_at } : {}),
      ...(row.updated_at ? { updatedAt: row.updated_at } : {}),
      ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
      linkedDirectories: parseLinkedDirectories(row.linked_directories_json),
      source: row.backend,
      ...(row.git_branch ? { gitBranch: row.git_branch } : {}),
      ...(row.model ? { model: row.model } : {}),
      score,
      confidence,
      matchReasons,
      snippets: snippetText
        ? [{ scope: "projection", field: "summary", text: snippetText }]
        : [],
    };
  }
}

type ExactMetadataMatch = {
  tier: number;
  confidence: ThreadSearchResult["confidence"];
  reason: ThreadSearchMatchReason;
};

function isAlphaNumChar(text: string, index: number): boolean {
  if (index < 0 || index >= text.length) return false;
  const code = text.charCodeAt(index);
  if (code < 128) {
    return (code >= 48 && code <= 57)
      || (code >= 65 && code <= 90)
      || (code >= 97 && code <= 122);
  }
  return /[\p{L}\p{N}]/u.test(text[index]!);
}

function containsBoundedPhrase(haystack: string, phrase: string): boolean {
  if (!phrase || !haystack) return false;
  const needLeft = isAlphaNumChar(phrase, 0);
  const needRight = isAlphaNumChar(phrase, phrase.length - 1);
  let from = 0;
  while (from <= haystack.length - phrase.length) {
    const pos = haystack.indexOf(phrase, from);
    if (pos < 0) return false;
    const leftOk = !needLeft || !isAlphaNumChar(haystack, pos - 1);
    const rightOk = !needRight || !isAlphaNumChar(haystack, pos + phrase.length);
    if (leftOk && rightOk) return true;
    from = pos + 1;
  }
  return false;
}

function containsAllMetadataTerms(haystack: string, terms: readonly { text: string; isNumeric: boolean }[]): boolean {
  if (!terms.length || !haystack) return false;
  return terms.every((term) => {
    let from = 0;
    while (from <= haystack.length - term.text.length) {
      const pos = haystack.indexOf(term.text, from);
      if (pos < 0) return false;
      const leftOk = !isAlphaNumChar(term.text, 0) || !isAlphaNumChar(haystack, pos - 1);
      const rightOk = !term.isNumeric || !isAlphaNumChar(haystack, pos + term.text.length);
      if (leftOk && rightOk) return true;
      from = pos + 1;
    }
    return false;
  });
}

function classifyExactMetadataMatch(
  row: ThreadSearchDocumentRow,
  rawQuery: string | undefined,
): ExactMetadataMatch {
  if (queryMatchesIdentifier(rawQuery, row.thread_id)) {
    return {
      tier: 120,
      confidence: "high",
      reason: { kind: "thread_id_match", field: "thread_id" },
    };
  }
  const title = row.title.trim().toLowerCase();
  const summary = row.summary?.toLowerCase() ?? "";
  const gitBranch = row.git_branch?.toLowerCase() ?? "";
  const projectKey = row.project_key?.toLowerCase() ?? "";
  const alternatives = threadSearchAlternatives(rawQuery ?? "");
  let best: ExactMetadataMatch = {
    tier: 40,
    confidence: "medium",
    reason: { kind: "summary_match", field: "projection" },
  };
  const consider = (candidate: ExactMetadataMatch): void => {
    if (candidate.tier > best.tier) best = candidate;
  };
  for (const alternative of alternatives) {
    const rawTerms = threadSearchTextTerms(alternative);
    const phrase = rawTerms.map((term) => term.text).join(" ").trim().toLowerCase();
    const barePhrase = rawTerms
      .flatMap((term) => term.text.match(/[\p{L}\p{N}_./:-]+/gu) ?? [])
      .join(" ")
      .toLowerCase();
    const terms = rawTerms.flatMap((term) =>
      (term.text.match(/[\p{L}\p{N}_./:-]+/gu) ?? []).map((word) => ({
        text: word.toLowerCase(),
        isNumeric: /^\d+$/.test(word),
      })),
    );
    if (!phrase && !barePhrase) continue;
    if (title === phrase || (barePhrase && title === barePhrase)) {
      return {
        tier: 110,
        confidence: "high",
        reason: { kind: "exact_title", field: "title" },
      };
    }
    if (containsBoundedPhrase(title, phrase)) {
      consider({
        tier: 95,
        confidence: "high",
        reason: { kind: "title_token_overlap", field: "title" },
      });
    } else if (barePhrase && barePhrase !== phrase && containsBoundedPhrase(title, barePhrase)) {
      consider({
        tier: 90,
        confidence: "high",
        reason: { kind: "title_token_overlap", field: "title" },
      });
    } else if (containsAllMetadataTerms(title, terms)) {
      consider({
        tier: 80,
        confidence: "high",
        reason: { kind: "title_token_overlap", field: "title" },
      });
    }
    if (containsBoundedPhrase(summary, phrase) || (barePhrase && containsBoundedPhrase(summary, barePhrase))) {
      consider({
        tier: 65,
        confidence: "medium",
        reason: { kind: "summary_match", field: "summary" },
      });
    }
    if (containsBoundedPhrase(gitBranch, phrase) || (barePhrase && containsBoundedPhrase(gitBranch, barePhrase))) {
      consider({
        tier: 65,
        confidence: "medium",
        reason: { kind: "branch_match", field: "git_branch" },
      });
    }
    if (containsBoundedPhrase(projectKey, phrase) || (barePhrase && containsBoundedPhrase(projectKey, barePhrase))) {
      consider({
        tier: 65,
        confidence: "medium",
        reason: { kind: "project_match", field: "project_key" },
      });
    }
  }
  return best;
}

const EMBEDDED_UUID_PATTERN = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const MIN_IDENTIFIER_PREFIX_LENGTH = 8;

function queryMatchesIdentifier(query: string | undefined, identifier: string): boolean {
  const raw = query?.trim();
  if (!raw || /\s/.test(raw)) return false;
  const needle = raw.replace(/^"+|"+$/g, "").toLowerCase();
  if (!needle) return false;
  const id = identifier.toLowerCase();
  const embeddedUuids = [...id.matchAll(EMBEDDED_UUID_PATTERN)].map((match) => match[0]);
  if (id === needle || embeddedUuids.some((uuid) => uuid === needle)) {
    return true;
  }
  // Only promote anchored identifier prefixes of sufficient length with
  // identifier structure (a digit or >= 8 hex chars) so short queries like `9`,
  // `889`, `face`, or provider prefixes like `session` / `session_` never
  // hijack top tier 120.
  if (needle.length < MIN_IDENTIFIER_PREFIX_LENGTH) return false;
  if (!/\d/.test(needle) && !/^[0-9a-f]{8}(?:-[0-9a-f]*)*$/.test(needle)) {
    return false;
  }
  return id.startsWith(needle) || embeddedUuids.some((uuid) => uuid.startsWith(needle));
}

function buildThreadSearchProjection(thread: AppServerThreadSummary) {
  return {
    identityKey: buildLegacyEncodedThreadIdentityKey(thread.source, thread.id),
    backend: thread.source,
    threadId: thread.id,
    title: thread.title,
    titleSource: thread.titleSource ?? null,
    summary: thread.summary ?? null,
    projectKey: thread.projectKey ?? null,
    createdAt: thread.createdAt ?? null,
    updatedAt: thread.updatedAt ?? null,
    archivedAt: thread.archivedAt ?? null,
    gitBranch: thread.gitBranch ?? null,
    gitOriginUrl: thread.gitOriginUrl ?? null,
    model: thread.model ?? null,
    linkedDirectoriesJson: JSON.stringify(thread.linkedDirectories),
    displayJson: JSON.stringify({
      source: thread.source,
      serviceTier: thread.serviceTier,
      reasoningEffort: thread.reasoningEffort,
    }),
    directoryLabels: thread.linkedDirectories.map((directory) => directory.label).join(" "),
    directoryPaths: thread.linkedDirectories
      .flatMap((directory) => [directory.path, directory.worktreePath].filter(Boolean))
      .join(" "),
    threadIdSearchText: buildThreadIdSearchText(thread.id),
  };
}

function buildThreadIdSearchText(threadId: string): string {
  const variants = new Set([threadId]);
  for (const match of threadId.matchAll(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
  )) {
    variants.add(match[0]);
  }
  return [...variants].join(" ");
}

function buildFilterWhereClause(filters: ThreadSearchFilters | undefined): {
  params: Record<string, unknown>;
  sql: string;
} {
  if (!filters) {
    return { params: {}, sql: "" };
  }
  const clauses: string[] = [];
  const params: Record<string, unknown> = {};

  if (filters.projectKeys?.length) {
    const placeholders = filters.projectKeys.map((projectKey, index) => {
      const param = `projectKey${index}`;
      params[param] = projectKey;
      return `@${param}`;
    });
    clauses.push(`d.project_key IN (${placeholders.join(", ")})`);
  }

  if (filters.models?.length) {
    const placeholders = filters.models.map((model, index) => {
      const param = `model${index}`;
      params[param] = model;
      return `@${param}`;
    });
    clauses.push(`d.model IN (${placeholders.join(", ")})`);
  }

  if (filters.dateRange?.from !== undefined) {
    params.dateFrom = filters.dateRange.from;
    clauses.push("COALESCE(d.updated_at, d.created_at, 0) >= @dateFrom");
  }
  if (filters.dateRange?.to !== undefined) {
    params.dateTo = filters.dateRange.to;
    clauses.push("COALESCE(d.updated_at, d.created_at, 0) <= @dateTo");
  }

  if (filters.directoryIds?.length) {
    clauses.push(buildJsonArrayPredicate(filters.directoryIds, "directoryId", params));
  }
  if (filters.directoryPaths?.length) {
    const pathPredicates = filters.directoryPaths.flatMap((directoryPath, index) => {
      const pathParam = `directoryPath${index}`;
      const worktreePathParam = `worktreePath${index}`;
      params[pathParam] = directoryPath;
      params[worktreePathParam] = directoryPath;
      return [
        `json_extract(value, '$.path') = @${pathParam}`,
        `json_extract(value, '$.worktreePath') = @${worktreePathParam}`,
      ];
    });
    clauses.push(
      `EXISTS (
        SELECT 1
          FROM json_each(d.linked_directories_json)
         WHERE ` + pathPredicates.join(" OR ") + `
      )`,
    );
  }

  return {
    params,
    sql: clauses.map((clause) => ` AND ${clause}`).join(""),
  };
}

function buildJsonArrayPredicate(
  values: string[],
  paramPrefix: string,
  params: Record<string, unknown>,
): string {
  const predicates = values.map((value, index) => {
    const param = `${paramPrefix}${index}`;
    params[param] = value;
    return `json_extract(value, '$.id') = @${param}`;
  });
  return `EXISTS (
    SELECT 1
      FROM json_each(d.linked_directories_json)
     WHERE ` + predicates.join(" OR ") + `
  )`;
}

function parseLinkedDirectories(value: string): LinkedDirectorySummary[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? (parsed as LinkedDirectorySummary[]) : [];
  } catch {
    return [];
  }
}
