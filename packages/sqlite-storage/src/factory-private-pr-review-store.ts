import type {
  FactoryPrivatePrReviewFinding,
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
  summary: string | null;
  findingsJson: string | null;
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
  summary?: string;
  findings?: FactoryPrivatePrReviewFinding[];
  modelEvidence?: FactoryPrivatePrReviewModelEvidence;
  now: number;
};

function parseFindings(raw: string | null): FactoryPrivatePrReviewFinding[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as FactoryPrivatePrReviewFinding[]) : undefined;
  } catch {
    return undefined;
  }
}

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
  const findings = row.result === "findings" ? parseFindings(row.findingsJson) : undefined;
  const validSummary = (row.result === "clear" || row.result === "findings") && row.summary ? row.summary : undefined;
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
    ...(validSummary ? { summary: validSummary } : {}),
    ...(findings ? { findings } : {}),
    ...(modelEvidence ? { modelEvidence } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Durable profile-local storage for operator-requested private review-only PR
 * reviews. Enforces at most one active attempt per (repository, pr_number)
 * via a partial unique index and records summary/findings only for valid
 * structured managed review outcomes.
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
        summary,
        findings_json AS findingsJson,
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
        summary,
        findings_json AS findingsJson,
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
        summary,
        findings_json AS findingsJson,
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
   * Batched read for a repository's Factory board page: one indexed query
   * instead of O(N) per-PR queries, grouping bounded recent records by PR.
   */
  listForRepository(repository: string, limit = 256): Map<number, FactoryPrivatePrReviewRecord[]> {
    const normalized = normalizePrivatePrRepository(repository);
    const capped = Math.max(1, Math.min(512, Math.trunc(limit)));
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
        summary,
        findings_json AS findingsJson,
        model_evidence_json AS modelEvidenceJson,
        created_at AS createdAt,
        updated_at AS updatedAt
      FROM factory_private_pr_reviews
      WHERE repository = ?
      ORDER BY updated_at DESC, id ASC
      LIMIT ?
    `).all(normalized, capped) as RawPrivatePrReviewRow[];
    const byPr = new Map<number, FactoryPrivatePrReviewRecord[]>();
    for (const raw of rows) {
      const record = hydrateRow(raw);
      if (!record) continue;
      let list = byPr.get(record.prNumber);
      if (!list) {
        list = [];
        byPr.set(record.prNumber, list);
      }
      if (list.length < 16) list.push(record);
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
              summary = NULL,
              findings_json = NULL,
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
          model_evidence_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    // Only valid complete managed review outcomes (`clear` or `findings`)
    // persist summary/findings evidence. Partial, inconclusive, failed, or
    // cancelled attempts persist only their non-evidence status and model
    // selection provenance.
    const storeSummary = input.result === "clear" || input.result === "findings"
      ? (input.summary ?? null)
      : null;
    const storeFindings = input.result === "findings" && input.findings && input.findings.length > 0
      ? JSON.stringify(input.findings)
      : null;
    const modelEvidenceJson = input.modelEvidence ? JSON.stringify(input.modelEvidence) : undefined;
    this.durable(() => {
      if (modelEvidenceJson !== undefined) {
        this.state.raw.prepare(`
          UPDATE factory_private_pr_reviews
          SET reviewer_thread_id = ?,
              turn_id = ?,
              result = ?,
              summary = ?,
              findings_json = ?,
              model_evidence_json = ?,
              updated_at = ?
          WHERE id = ?
            AND result IS NULL
            AND (turn_id IS NULL OR (turn_id = ? AND reviewer_thread_id = ?))
        `).run(
          input.reviewerThreadId,
          input.turnId,
          input.result,
          storeSummary,
          storeFindings,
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
              summary = ?,
              findings_json = ?,
              updated_at = ?
          WHERE id = ?
            AND result IS NULL
            AND (turn_id IS NULL OR (turn_id = ? AND reviewer_thread_id = ?))
        `).run(
          input.reviewerThreadId,
          input.turnId,
          input.result,
          storeSummary,
          storeFindings,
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
          SET result = 'refused', summary = NULL, findings_json = NULL, model_evidence_json = ?, updated_at = ?
          WHERE id = ? AND result IS NULL AND turn_id IS NULL
        `).run(modelEvidenceJson, now, id);
      } else {
        this.state.raw.prepare(`
          UPDATE factory_private_pr_reviews
          SET result = 'refused', summary = NULL, findings_json = NULL, updated_at = ?
          WHERE id = ? AND result IS NULL AND turn_id IS NULL
        `).run(now, id);
      }
    });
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
