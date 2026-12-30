import {
  recordAgentReviewRepair,
  reviewRepairStatusKeys,
  type AgentReviewBudget,
} from "@pwragent/owner-core/agent-review-admission";
import type { OwnerThreadIdentity } from "@pwragent/owner-core/thread-storage";
import { buildLegacyEncodedThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import type { StateDb } from "./state-db.js";

export function agentReviewBudgetKey(thread: OwnerThreadIdentity): string {
  return `agent_review_admission:${buildLegacyEncodedThreadIdentityKey(thread.backend, thread.threadId)}`;
}

export function readAgentReviewBudget(db: StateDb, thread: OwnerThreadIdentity): AgentReviewBudget | undefined {
  const value = db.getMeta(agentReviewBudgetKey(thread));
  return value === undefined ? undefined : JSON.parse(value) as AgentReviewBudget;
}

/** A live turn and an inline reviewer report share the same durable repair lock. */
export function recordSqliteReviewRepair(
  db: StateDb,
  thread: OwnerThreadIdentity,
  turnId?: string,
  pullRequestKeys?: readonly string[],
  canonicalizePrKey?: (key: string) => string,
): void {
  const statusKeys = pullRequestKeys && reviewRepairStatusKeys(pullRequestKeys, canonicalizePrKey);
  const transition = () => {
    // A PR that was already terminal cannot vouch for a later repair on a
    // reused branch. Older cache rows carry the lifecycle in state.
    const terminal = statusKeys?.length && db.raw.prepare(`
      SELECT 1 FROM pr_status_cache
      WHERE pr_key IN (SELECT value FROM json_each(?))
        AND CASE WHEN json_valid(payload)
          THEN coalesce(json_extract(payload, '$.lifecycleState'), json_extract(payload, '$.state')) IN ('closed', 'merged')
          ELSE 1 END
      LIMIT 1
    `).get(JSON.stringify(statusKeys));
    return recordAgentReviewRepair(readAgentReviewBudget(db, thread), turnId, terminal ? undefined : pullRequestKeys);
  };
  const save = () => {
    const next = transition();
    if (next) db.setMeta(agentReviewBudgetKey(thread), JSON.stringify(next));
  };
  if (db.raw.inTransaction) save();
  else if (transition()) db.raw.transaction(save).immediate();
}
