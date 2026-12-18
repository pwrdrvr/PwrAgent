import { dirname } from "node:path";
import {
  changeFactoryWorktreePoolSlot,
  type FactoryWorktreePoolChange,
  type FactoryWorktreePoolClaim,
  type FactoryWorktreePoolSlot,
  type FactoryWorktreePoolStore,
} from "@pwragent/owner-core/factory-worktree-pool";
import { isFactoryWorktreePoolSize } from "@pwragent/shared/factory-delivery-loop";
import type { StateDb } from "./state-db";

export const FACTORY_WORKTREE_POOL_SCHEMA = `
CREATE TABLE IF NOT EXISTS factory_worktree_pool (
  path TEXT PRIMARY KEY NOT NULL,
  project_key TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('idle', 'leased', 'dirty_quarantined', 'resetting')),
  revision INTEGER NOT NULL,
  issue_id TEXT,
  thread_id TEXT,
  slot_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_factory_worktree_pool_path_nocase
  ON factory_worktree_pool(path COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_factory_worktree_pool_project_state
  ON factory_worktree_pool(project_key, state, path);
CREATE INDEX IF NOT EXISTS idx_factory_worktree_pool_recovery
  ON factory_worktree_pool(state) WHERE state IN ('leased', 'resetting');
CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_worktree_pool_active_thread
  ON factory_worktree_pool(thread_id) WHERE state IN ('leased', 'resetting') AND thread_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_factory_worktree_pool_active_issue
  ON factory_worktree_pool(project_key, issue_id) WHERE state IN ('leased', 'resetting') AND issue_id IS NOT NULL;
`;

type SlotRow = { slot_json: string };

function decode(row: SlotRow): FactoryWorktreePoolSlot {
  return JSON.parse(row.slot_json) as FactoryWorktreePoolSlot;
}

export class SqliteFactoryWorktreePoolStore implements FactoryWorktreePoolStore {
  constructor(private readonly db: StateDb) {}

  list(projectKey: string): FactoryWorktreePoolSlot[] {
    return (this.db.raw.prepare(`
      SELECT slot_json FROM factory_worktree_pool WHERE project_key = ? ORDER BY path
    `).all(projectKey) as SlotRow[]).map(decode);
  }

  recoveryCandidates(): FactoryWorktreePoolSlot[] {
    return (this.db.raw.prepare(`
      SELECT slot_json FROM factory_worktree_pool WHERE state IN ('leased', 'resetting')
      ORDER BY project_key, path
    `).all() as SlotRow[]).map(decode);
  }

  read(path: string): FactoryWorktreePoolSlot | undefined {
    const row = this.db.raw.prepare("SELECT slot_json FROM factory_worktree_pool WHERE path = ?").get(path) as SlotRow | undefined;
    return row && decode(row);
  }

  hasSlots(): boolean {
    return Boolean(this.db.raw.prepare("SELECT 1 FROM factory_worktree_pool LIMIT 1").get());
  }

  hasCanonicalPath(canonical: string): boolean {
    if (process.platform === "win32") {
      return Boolean(this.db.raw.prepare("SELECT 1 FROM factory_worktree_pool WHERE path = ? COLLATE NOCASE").get(canonical));
    }
    return Boolean(this.db.raw.prepare("SELECT 1 FROM factory_worktree_pool WHERE path = ?").get(canonical));
  }

  readLeaseForThread(threadId: string): FactoryWorktreePoolSlot | undefined {
    const row = this.db.raw.prepare(`
      SELECT slot_json FROM factory_worktree_pool
      WHERE thread_id = ? AND state IN ('leased', 'resetting')
    `).get(threadId) as SlotRow | undefined;
    return row && decode(row);
  }

  claim(request: FactoryWorktreePoolClaim): FactoryWorktreePoolSlot | undefined {
    const { projectKey, path, issueId, branch, capacity } = request;
    if (!isFactoryWorktreePoolSize(capacity) || capacity === 0) return;
    return this.db.raw.transaction(() => {
      const slots = this.list(projectKey);
      if (slots.some((slot) => slot.issueId === issueId && (slot.state === "leased" || slot.state === "resetting"))) {
        throw new Error("This Factory issue already owns a worktree pool slot.");
      }
      const available = slots.filter((slot) => slot.state !== "dirty_quarantined");
      const root = dirname(dirname(path));
      const idle = available.find((slot) => slot.state === "idle" && dirname(dirname(slot.path)) === root
        && slot.rootIdentity === request.rootIdentity);
      if (available.length > capacity || (!idle && available.length === capacity)) return;

      const next: FactoryWorktreePoolSlot = {
        ...idle,
        projectKey, path: idle?.path ?? path, state: "leased", revision: (idle?.revision ?? 0) + 1,
        issueId, branch, rootIdentity: request.rootIdentity, leasedAt: Date.now(),
      };
      if (idle) {
        this.writeChange(idle, next);
      } else {
        this.db.raw.prepare(`
          INSERT INTO factory_worktree_pool (path, project_key, state, revision, issue_id, slot_json)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(next.path, projectKey, next.state, next.revision, issueId, JSON.stringify(next));
      }
      return next;
    }).immediate();
  }

  change(current: FactoryWorktreePoolSlot, change: FactoryWorktreePoolChange): FactoryWorktreePoolSlot | undefined {
    const next = changeFactoryWorktreePoolSlot(current, change);
    return next && this.writeChange(current, next) ? next : undefined;
  }

  evict(current: FactoryWorktreePoolSlot): boolean {
    if (current.state !== "resetting") return false;
    return this.db.raw.prepare(`
      DELETE FROM factory_worktree_pool WHERE path = ? AND revision = ? AND state = 'resetting'
    `).run(current.path, current.revision).changes === 1;
  }

  private writeChange(current: FactoryWorktreePoolSlot, next: FactoryWorktreePoolSlot): boolean {
    return this.db.raw.prepare(`
      UPDATE factory_worktree_pool SET state = ?, revision = ?, issue_id = ?, thread_id = ?, slot_json = ?
      WHERE path = ? AND revision = ?
    `).run(next.state, next.revision, next.issueId ?? null, next.threadId ?? null, JSON.stringify(next), current.path, current.revision).changes === 1;
  }
}
