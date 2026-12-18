import type { StateDb } from "./state-db";

/**
 * A Decision Model review-coverage verdict for one PR. Only the verdict,
 * reason code, a reason of at most 280 characters, and the cache key are
 * stored; never diff or transcript text. One row per PR: a newer head
 * replaces the row, so storage stays bounded by the PRs ever judged.
 */
export type FactoryReviewCoverageVerdictRow = {
  prKey: string;
  headOid: string;
  cacheKey: string;
  verdict: "covered" | "needs_review";
  reasonCode: string;
  reason: string;
  judgedAt: number;
};

export class SqliteFactoryReviewCoverageStore {
  constructor(private readonly state: StateDb) {}

  /** The stored verdict for `prKey`, only when it was judged for `cacheKey`. */
  read(prKey: string, cacheKey: string): FactoryReviewCoverageVerdictRow | undefined {
    return this.state.raw.prepare(`
      SELECT pr_key AS prKey, head_oid AS headOid, cache_key AS cacheKey, verdict,
        reason_code AS reasonCode, reason, judged_at AS judgedAt
      FROM factory_review_coverage_verdicts WHERE pr_key = ? AND cache_key = ?
    `).get(prKey, cacheKey) as FactoryReviewCoverageVerdictRow | undefined;
  }

  /** One statement and one commit; an unchanged verdict for the same key writes nothing. */
  record(row: FactoryReviewCoverageVerdictRow): boolean {
    return this.state.raw.prepare(`
      INSERT INTO factory_review_coverage_verdicts
        (pr_key, head_oid, cache_key, verdict, reason_code, reason, judged_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (pr_key) DO UPDATE SET
        head_oid = excluded.head_oid, cache_key = excluded.cache_key, verdict = excluded.verdict,
        reason_code = excluded.reason_code, reason = excluded.reason, judged_at = excluded.judged_at
      WHERE factory_review_coverage_verdicts.cache_key <> excluded.cache_key
        OR factory_review_coverage_verdicts.verdict <> excluded.verdict
        OR factory_review_coverage_verdicts.reason <> excluded.reason
    `).run(
      row.prKey,
      row.headOid,
      row.cacheKey,
      row.verdict,
      row.reasonCode,
      row.reason,
      row.judgedAt,
    ).changes === 1;
  }
}
