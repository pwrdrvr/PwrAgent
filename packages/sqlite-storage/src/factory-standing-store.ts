import { durableFactoryWrite } from "./factory-publication-store";
import type { StateDb } from "./state-db";

export type FactoryStandingGrant = {
  id: string; projectKey: string; scopeJson: string; expiresAt: number; jobCap: number;
  state: "active" | "paused" | "revoked";
};
export type FactoryStandingJob = {
  approvalId: string; grantId: string; planId: string; evidenceId: string; inputDigest: string;
  assessmentJson: string | null; prKey: string | null; headOid: string;
  attachmentConfirmed: number;
  wakeUsed: number; wakeResult: string | null;
};

export class SqliteFactoryStandingStore {
  constructor(private readonly state: StateDb) {}

  grant(projectKey: string): FactoryStandingGrant | undefined {
    return this.state.raw.prepare(`
      SELECT id, project_key AS projectKey, scope_json AS scopeJson, expires_at AS expiresAt, job_cap AS jobCap, state
      FROM factory_standing_grants WHERE project_key = ?
    `).get(projectKey) as FactoryStandingGrant | undefined;
  }

  arm(grant: FactoryStandingGrant): boolean {
    return durableFactoryWrite(this.state, () => this.state.raw.prepare(`
      INSERT INTO factory_standing_grants (id, project_key, scope_json, expires_at, job_cap, state)
      VALUES (?, ?, ?, ?, ?, 'active') ON CONFLICT DO NOTHING
    `).run(grant.id, grant.projectKey, grant.scopeJson, grant.expiresAt, grant.jobCap).changes === 1);
  }

  stop(id: string, state: "paused" | "revoked"): boolean {
    return durableFactoryWrite(this.state, () => this.state.raw.prepare(`
      UPDATE factory_standing_grants SET state = ? WHERE id = ? AND state <> 'revoked' AND state <> ?
    `).run(state, id, state).changes === 1);
  }

  used(id: string): number {
    return (this.state.raw.prepare(`
      SELECT count(*) AS total FROM factory_standing_jobs WHERE grant_id = ?
    `).get(id) as { total: number }).total;
  }

  job(approvalId: string): FactoryStandingJob | undefined {
    return this.state.raw.prepare(`
      SELECT approval_id AS approvalId, grant_id AS grantId, plan_id AS planId, evidence_id AS evidenceId,
        input_digest AS inputDigest, assessment_json AS assessmentJson, pr_key AS prKey, head_oid AS headOid,
        attachment_confirmed AS attachmentConfirmed, wake_used AS wakeUsed, wake_result AS wakeResult
      FROM factory_standing_jobs WHERE approval_id = ?
    `).get(approvalId) as FactoryStandingJob | undefined;
  }

  hasPassingWake(prKey: string, headOid: string, now: number): boolean {
    return !!this.state.raw.prepare(`
      SELECT 1 FROM factory_standing_jobs AS job
      JOIN factory_standing_grants AS grant ON grant.id = job.grant_id
      WHERE job.pr_key = ? AND job.head_oid = ? AND job.wake_used = 0
        AND grant.state = 'active' AND grant.expires_at > ?
    `).get(prKey, headOid, now);
  }

  reserve(grant: FactoryStandingGrant, job: Pick<FactoryStandingJob,
    "approvalId" | "planId" | "evidenceId" | "inputDigest" | "headOid">, now: () => number, assertCurrent: () => void): boolean {
    return durableFactoryWrite(this.state, () => {
      const current = this.grant(grant.projectKey);
      if (current?.id !== grant.id || current.state !== "active" || current.expiresAt <= now() || this.used(current.id) >= current.jobCap) return false;
      assertCurrent();
      return this.state.raw.prepare(`
        INSERT INTO factory_standing_jobs (approval_id, grant_id, plan_id, evidence_id, input_digest, head_oid)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(job.approvalId, grant.id, job.planId, job.evidenceId, job.inputDigest, job.headOid).changes === 1;
    });
  }

  assess(approvalId: string, inputDigest: string, assessmentJson: string): boolean {
    return durableFactoryWrite(this.state, () => this.state.raw.prepare(`
      UPDATE factory_standing_jobs SET assessment_json = ? WHERE approval_id = ? AND input_digest = ? AND assessment_json IS NULL
    `).run(assessmentJson, approvalId, inputDigest).changes === 1);
  }

  track(job: FactoryStandingJob, prKey: string, assertCurrent: () => void): boolean {
    return durableFactoryWrite(this.state, () => {
      assertCurrent();
      return this.state.raw.prepare(`
        UPDATE OR IGNORE factory_standing_jobs SET pr_key = ? WHERE approval_id = ? AND plan_id = ? AND pr_key IS NULL
      `).run(prKey, job.approvalId, job.planId).changes === 1;
    });
  }

  confirmAttachment(job: FactoryStandingJob, prKey: string): boolean {
    return durableFactoryWrite(this.state, () => this.state.raw.prepare(`
      UPDATE factory_standing_jobs SET attachment_confirmed = 1
      WHERE approval_id = ? AND plan_id = ? AND pr_key = ? AND attachment_confirmed = 0
    `).run(job.approvalId, job.planId, prKey).changes === 1);
  }

  claimWake(job: FactoryStandingJob, attempt: 1 | 2, assertActive: () => void): boolean {
    return durableFactoryWrite(this.state, () => {
      assertActive();
      return this.state.raw.prepare(`
        UPDATE factory_standing_jobs SET wake_used = ?, wake_result = NULL
        WHERE approval_id = ? AND pr_key = ? AND wake_used = ?
      `).run(attempt, job.approvalId, job.prKey, attempt - 1).changes === 1;
    });
  }

  finishWake(approvalId: string, attempt: 1 | 2, result: string): void {
    durableFactoryWrite(this.state, () => this.state.raw.prepare(`
      UPDATE factory_standing_jobs SET wake_result = ? WHERE approval_id = ? AND wake_used = ? AND wake_result IS NULL
    `).run(result, approvalId, attempt));
  }
}
