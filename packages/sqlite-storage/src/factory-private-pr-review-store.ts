import type {
  FactoryPrivatePrReviewModelEvidence,
  FactoryPrivatePrReviewRecord,
  FactoryPrivatePrReviewResult,
} from "@pwragent/shared/factory-private-pr-review";
import { normalizePrivatePrRepository } from "@pwragent/owner-core/factory-private-pr-review";
import type { StateDb } from "./state-db";

type RawPrivatePrReviewRow = {
  id: string;
  projectKey: string;
  repository: string;
  prNumber: number;
  prUrl: string;
  headOid: string;
  baseOid: string;
  mergeBaseOid: string;
  isFork: number;
  runtimeId: string;
  reviewerThreadId: string | null;
  turnId: string | null;
  result: FactoryPrivatePrReviewResult | null;
  findingCount: number;
  modelEvidenceJson: string | null;
  createdAt: number;
  updatedAt: number;
};

export type ClaimPrivatePrReviewInput = {
  id: string;
  projectKey: string;
  repository: string;
  prNumber: number;
  prUrl: string;
  headOid: string;
  baseOid: string;
  mergeBaseOid: string;
  isFork: boolean;
  runtimeId: string;
  modelEvidence?: FactoryPrivatePrReviewModelEvidence;
  now: number;
};

export type ObserveSettledPrivatePrReviewInput = {
  id: string;
  reviewerThreadId: string;
  turnId: string;
  result: Exclude<FactoryPrivatePrReviewResult, "refused">;
  findingCount?: number;
  modelEvidence?: FactoryPrivatePrReviewModelEvidence;
  now: number;
};

function parseModelEvidence(raw: string | null): FactoryPrivatePrReviewModelEvidence | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as FactoryPrivatePrReviewModelEvidence)
      : undefined;
  } catch {
    return undefined;
  }
}

function hydrateRow(row: RawPrivatePrReviewRow | undefined): FactoryPrivatePrReviewRecord | undefined {
  if (!row) return undefined;
  const findingCount = row.result === "findings" && Number.isSafeInteger(row.findingCount) && row.findingCount > 0
    ? row.findingCount
    : 0;
  const modelEvidence = parseModelEvidence(row.modelEvidenceJson);
  return {
    id: row.id,
    projectKey: row.projectKey,
    repository: row.repository,
    prNumber: row.prNumber,
    prUrl: row.prUrl,
    headOid: row.headOid,
    baseOid: row.baseOid,
    mergeBaseOid: row.mergeBaseOid,
    isFork: row.isFork === 1,
    runtimeId: row.runtimeId,
    ...(row.reviewerThreadId ? { reviewerThreadId: row.reviewerThreadId } : {}),
    ...(row.turnId ? { turnId: row.turnId } : {}),
    ...(row.result ? { result: row.result } : {}),
    findingCount,
    ...(modelEvidence ? { modelEvidence } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Durable profile-local storage for operator-requested private review-only PR
 * reviews. Stores strictly structured metadata (zero assistant prose) and
 * enforces at most one active attempt per (repository, pr_number) via a
 * partial unique index.
 */
export class SqliteFactoryPrivatePrReviewStore {
  constructor(private readonly state: StateDb) {}

  read(id: string): FactoryPrivatePrReviewRecord | undefined {
    const row = this.state.raw.prepare(`
      SELECT
        id,
        project_key AS projectKey,
        repository,
        pr_number AS prNumber,
        pr_url AS prUrl,
        head_oid AS headOid,
        base_oid AS baseOid,
        merge_base_oid AS mergeBaseOid,
        is_fork AS isFork,
        runtime_id AS runtimeId,
        reviewer_thread_id AS reviewerThreadId,
        turn_id AS turnId,
        result,
        finding_count AS findingCount,
        model_evidence_json AS modelEvidenceJson,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM factory_private_pr_reviews
      WHERE id = ?
    `).get(id) as RawPrivatePrReviewRow | undefined;
    return hydrateRow(row);
  }

  readActiveForPr(repository: string, prNumber: number): FactoryPrivatePrReviewRecord | undefined {
    const normalized = normalizePrivatePrRepository(repository);
    const row = this.state.raw.prepare(`
      SELECT
        id,
        project_key AS projectKey,
        repository,
        pr_number AS prNumber,
        pr_url AS prUrl,
        head_oid AS headOid,
        base_oid AS baseOid,
        merge_base_oid AS mergeBaseOid,
        is_fork AS isFork,
        runtime_id AS runtimeId,
        reviewer_thread_id AS reviewerThreadId,
        turn_id AS turnId,
        result,
        finding_count AS findingCount,
        model_evidence_json AS modelEvidenceJson,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM factory_private_pr_reviews
      WHERE repository = ? AND pr_number = ? AND result IS NULL
      LIMIT 1
    `).get(normalized, prNumber) as RawPrivatePrReviewRow | undefined;
    return hydrateRow(row);
  }

  listForPr(repository: string, prNumber: number, limit = 16): FactoryPrivatePrReviewRecord[] {
    const normalized = normalizePrivatePrRepository(repository);
    const capped = Math.max(1, Math.min(64, Math.trunc(limit)));
    const rows = this.state.raw.prepare(`
      SELECT
        id,
        project_key AS projectKey,
        repository,
        pr_number AS prNumber,
        pr_url AS prUrl,
        head_oid AS headOid,
        base_oid AS baseOid,
        merge_base_oid AS mergeBaseOid,
        is_fork AS isFork,
        runtime_id AS runtimeId,
        reviewer_thread_id AS reviewerThreadId,
        turn_id AS turnId,
        result,
        finding_count AS findingCount,
        model_evidence_json AS modelEvidenceJson,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM factory_private_pr_reviews
      WHERE repository = ? AND pr_number = ?
      ORDER BY updated_at DESC, id ASC
      LIMIT ?
    `).all(normalized, prNumber, capped) as RawPrivatePrReviewRow[];
    return rows.map((row) => hydrateRow(row)!).filter(Boolean);
  }

  /**
   * Batched read scoped to the requested PR numbers with a per-PR bound before
   * limiting: one indexed SQLite query per board page, and unrelated PR history
   * never crowds out an open PR's active or valid review evidence.
   */
  listForPrs(
    repository: string,
    prNumbers: readonly number[],
    perPrLimit = 16,
  ): Map<number, FactoryPrivatePrReviewRecord[]> {
    const byPr = new Map<number, FactoryPrivatePrReviewRecord[]>();
    const uniquePrs = [...new Set(prNumbers.filter((n) => Number.isSafeInteger(n) && n > 0))];
    if (uniquePrs.length === 0) return byPr;
    const normalized = normalizePrivatePrRepository(repository);
    const capped = Math.max(1, Math.min(64, Math.trunc(perPrLimit)));
    const rows = this.state.raw.prepare(`
      WITH ranked AS (
        SELECT
          id,
          project_key AS projectKey,
          repository,
          pr_number AS prNumber,
          pr_url AS prUrl,
          head_oid AS headOid,
          base_oid AS baseOid,
          merge_base_oid AS mergeBaseOid,
          is_fork AS isFork,
          runtime_id AS runtimeId,
          reviewer_thread_id AS reviewerThreadId,
          turn_id AS turnId,
          result,
          finding_count AS findingCount,
          model_evidence_json AS modelEvidenceJson,
          created_at AS createdAt,
          updated_at AS updatedAt,
          ROW_NUMBER() OVER (
            PARTITION BY pr_number
            ORDER BY
              CASE WHEN result IS NULL OR result IN ('clear', 'findings') THEN 0 ELSE 1 END ASC,
              updated_at DESC,
              id ASC
          ) AS rn
        FROM factory_private_pr_reviews
        WHERE repository = ?
          AND pr_number IN (SELECT value FROM json_each(?))
      )
      SELECT
        id,
        projectKey,
        repository,
        prNumber,
        prUrl,
        headOid,
        baseOid,
        mergeBaseOid,
        isFork,
        runtimeId,
        reviewerThreadId,
        turnId,
        result,
        findingCount,
        modelEvidenceJson,
        createdAt,
        updatedAt
      FROM ranked
      WHERE rn <= ?
      ORDER BY prNumber ASC, updatedAt DESC, id ASC
    `).all(normalized, JSON.stringify(uniquePrs), capped) as RawPrivatePrReviewRow[];
    for (const raw of rows) {
      const record = hydrateRow(raw);
      if (!record) continue;
      let list = byPr.get(record.prNumber);
      if (!list) {
        list = [];
        byPr.set(record.prNumber, list);
      }
      list.push(record);
    }
    return byPr;
  }

  claim(attempt: ClaimPrivatePrReviewInput): boolean {
    const normalizedRepo = normalizePrivatePrRepository(attempt.repository);
    const headOid = attempt.headOid.trim().toLowerCase();
    const baseOid = attempt.baseOid.trim().toLowerCase();
    const mergeBaseOid = attempt.mergeBaseOid.trim().toLowerCase();
    const isFork = attempt.isFork ? 1 : 0;
    const modelEvidenceJson = attempt.modelEvidence ? JSON.stringify(attempt.modelEvidence) : null;
    return this.durable(() => {
      const existing = this.read(attempt.id);
      // Only non-evidence terminal outcomes (refused, failed, cancelled,
      // inconclusive) may be reclaimed for a fresh operator retry. Valid
      // evidence (`clear`, `findings`) and active/uncertain rows (`result IS NULL`)
      // are never overwritten.
      if (existing) {
        if (
          existing.result !== "refused"
          && existing.result !== "failed"
          && existing.result !== "cancelled"
          && existing.result !== "inconclusive"
        ) {
          return false;
        }
        return this.state.raw.prepare(`
          UPDATE OR IGNORE factory_private_pr_reviews
          SET merge_base_oid = ?,
              is_fork = ?,
              runtime_id = ?,
              reviewer_thread_id = NULL,
              turn_id = NULL,
              result = NULL,
              finding_count = 0,
              model_evidence_json = ?,
              updated_at = ?
          WHERE id = ?
            AND repository = ?
            AND pr_number = ?
            AND result IN ('refused', 'failed', 'cancelled', 'inconclusive')
        `).run(
          mergeBaseOid,
          isFork,
          attempt.runtimeId,
          modelEvidenceJson,
          attempt.now,
          attempt.id,
          normalizedRepo,
          attempt.prNumber,
        ).changes === 1;
      }
      return this.state.raw.prepare(`
        INSERT INTO factory_private_pr_reviews (
          id, project_key, repository, pr_number, pr_url,
          head_oid, base_oid, merge_base_oid, is_fork, runtime_id,
          finding_count, model_evidence_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
        ON CONFLICT DO NOTHING
      `).run(
        attempt.id,
        attempt.projectKey,
        normalizedRepo,
        attempt.prNumber,
        attempt.prUrl,
        headOid,
        baseOid,
        mergeBaseOid,
        isFork,
        attempt.runtimeId,
        modelEvidenceJson,
        attempt.now,
        attempt.now,
      ).changes === 1;
    });
  }

  observeStarted(
    id: string,
    reviewerThreadId: string,
    turnId: string,
    now: number,
    modelEvidence?: FactoryPrivatePrReviewModelEvidence,
  ): void {
    const modelEvidenceJson = modelEvidence ? JSON.stringify(modelEvidence) : undefined;
    this.durable(() => {
      if (modelEvidenceJson !== undefined) {
        this.state.raw.prepare(`
          UPDATE factory_private_pr_reviews
          SET reviewer_thread_id = ?, turn_id = ?, model_evidence_json = ?, updated_at = ?
          WHERE id = ? AND result IS NULL AND turn_id IS NULL
        `).run(reviewerThreadId, turnId, modelEvidenceJson, now, id);
      } else {
        this.state.raw.prepare(`
          UPDATE factory_private_pr_reviews
          SET reviewer_thread_id = ?, turn_id = ?, updated_at = ?
          WHERE id = ? AND result IS NULL AND turn_id IS NULL
        `).run(reviewerThreadId, turnId, now, id);
      }
    });
  }

  observeSettled(input: ObserveSettledPrivatePrReviewInput): void {
    const findingCount = input.result === "findings"
      && typeof input.findingCount === "number"
      && Number.isSafeInteger(input.findingCount)
      && input.findingCount > 0
      ? input.findingCount
      : 0;
    const modelEvidenceJson = input.modelEvidence ? JSON.stringify(input.modelEvidence) : undefined;
    this.durable(() => {
      if (modelEvidenceJson !== undefined) {
        this.state.raw.prepare(`
          UPDATE factory_private_pr_reviews
          SET reviewer_thread_id = ?,
              turn_id = ?,
              result = ?,
              finding_count = ?,
              model_evidence_json = ?,
              updated_at = ?
          WHERE id = ?
            AND result IS NULL
            AND (turn_id IS NULL OR (turn_id = ? AND reviewer_thread_id = ?))
        `).run(
          input.reviewerThreadId,
          input.turnId,
          input.result,
          findingCount,
          modelEvidenceJson,
          input.now,
          input.id,
          input.turnId,
          input.reviewerThreadId,
        );
      } else {
        this.state.raw.prepare(`
          UPDATE factory_private_pr_reviews
          SET reviewer_thread_id = ?,
              turn_id = ?,
              result = ?,
              finding_count = ?,
              updated_at = ?
          WHERE id = ?
            AND result IS NULL
            AND (turn_id IS NULL OR (turn_id = ? AND reviewer_thread_id = ?))
        `).run(
          input.reviewerThreadId,
          input.turnId,
          input.result,
          findingCount,
          input.now,
          input.id,
          input.turnId,
          input.reviewerThreadId,
        );
      }
    });
  }

  observeRefused(id: string, now: number, modelEvidence?: FactoryPrivatePrReviewModelEvidence): void {
    const modelEvidenceJson = modelEvidence ? JSON.stringify(modelEvidence) : undefined;
    this.durable(() => {
      if (modelEvidenceJson !== undefined) {
        this.state.raw.prepare(`
          UPDATE factory_private_pr_reviews
          SET result = 'refused', finding_count = 0, model_evidence_json = ?, updated_at = ?
          WHERE id = ? AND result IS NULL AND turn_id IS NULL
        `).run(modelEvidenceJson, now, id);
      } else {
        this.state.raw.prepare(`
          UPDATE factory_private_pr_reviews
          SET result = 'refused', finding_count = 0, updated_at = ?
          WHERE id = ? AND result IS NULL AND turn_id IS NULL
        `).run(now, id);
      }
    });
  }

  /**
   * Explicitly closes an abandoned/uncertain active claim (`result IS NULL`) as
   * `cancelled` so a future operator review can proceed without silently
   * duplicating an unknown attempt.
   */
  abandon(id: string, now: number): boolean {
    return this.durable(() =>
      this.state.raw.prepare(`
        UPDATE factory_private_pr_reviews
        SET result = 'cancelled', finding_count = 0, updated_at = ?
        WHERE id = ? AND result IS NULL
      `).run(now, id).changes === 1,
    );
  }

  private durable<T>(write: () => T): T {
    const db = this.state.raw;
    const synchronous = db.pragma("synchronous", { simple: true }) as number;
    db.pragma("synchronous = FULL");
    try {
      return db.transaction(write).immediate();
    } finally {
      db.pragma(`synchronous = ${synchronous}`);
    }
  }
}
