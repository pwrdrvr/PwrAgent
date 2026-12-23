import type {
  FactoryDispatchIntentStore,
  FactoryDispatchReceiptStore,
} from "@pwragent/owner-core/factory-dispatch-owner";
import type { FactoryWorkHolderStore } from "@pwragent/owner-core/factory-work-holders";
import {
  compareFactoryWorkHolders,
  type FactoryDispatchIntent,
  type FactoryDispatchReceipt,
  type FactoryWorkHolder,
} from "@pwragent/shared/factory-dispatch";
import type { StateDb } from "./state-db";

/** One row per dispatch key on the owner, one per item on the coordinator, and one per held item everywhere. */
export const FACTORY_DISPATCH_SCHEMA = `
CREATE TABLE IF NOT EXISTS factory_dispatch_receipts (
  coordinator_id TEXT NOT NULL,
  dispatch_key TEXT NOT NULL,
  repository_key TEXT NOT NULL,
  work_item TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved', 'thread', 'retired')),
  updated_at INTEGER NOT NULL,
  receipt_json TEXT NOT NULL,
  PRIMARY KEY (coordinator_id, dispatch_key)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS factory_dispatch_receipts_item
  ON factory_dispatch_receipts(repository_key, work_item, updated_at DESC) WHERE state = 'thread';

CREATE TABLE IF NOT EXISTS factory_dispatch_intents (
  project_key TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  dispatch_key TEXT NOT NULL,
  intent_json TEXT NOT NULL,
  PRIMARY KEY (project_key, issue_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS factory_work_holders (
  repository_key TEXT NOT NULL,
  work_item TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  holder_json TEXT NOT NULL,
  PRIMARY KEY (repository_key, work_item)
) WITHOUT ROWID;
`;

const DAY_MS = 24 * 60 * 60_000;

/** Far longer than a request can be in flight or a coordinator can keep an unsettled intent in use. */
const RECEIPT_RETENTION_MS = 90 * DAY_MS;

/** Nothing indexes the age of a row, so forgetting old ones reads the whole table. Once a day is enough. */
class DailySweep {
  private last: number | undefined;

  /** Due again after a day, and also after the clock moved back by more than a day. */
  isDue(now: number): boolean {
    return this.last === undefined || Math.abs(now - this.last) >= DAY_MS;
  }

  done(now: number): void {
    this.last = now;
  }
}

/** The next step is an effect on another machine or a new thread, so the record must reach disk first. */
function durable<T>(state: StateDb, write: () => T): T {
  const db = state.raw;
  const synchronous = db.pragma("synchronous", { simple: true }) as number;
  db.pragma("synchronous = FULL");
  try { return db.transaction(write).immediate(); }
  finally { db.pragma(`synchronous = ${synchronous}`); }
}

function parseReceipt(row: { receipt_json: string } | undefined): FactoryDispatchReceipt | undefined {
  return row ? JSON.parse(row.receipt_json) as FactoryDispatchReceipt : undefined;
}

export class SqliteFactoryDispatchReceiptStore implements FactoryDispatchReceiptStore {
  private readonly sweep = new DailySweep();

  constructor(private readonly state: StateDb) {}

  read(coordinatorId: string, dispatchKey: string): FactoryDispatchReceipt | undefined {
    return parseReceipt(this.state.raw.prepare(`
      SELECT receipt_json FROM factory_dispatch_receipts WHERE coordinator_id = ? AND dispatch_key = ?
    `).get(coordinatorId, dispatchKey) as { receipt_json: string } | undefined);
  }

  findWorkItem(repositoryKey: string, workItemKey: string): FactoryDispatchReceipt | undefined {
    return parseReceipt(this.state.raw.prepare(`
      SELECT receipt_json FROM factory_dispatch_receipts
      WHERE repository_key = ? AND work_item = ? AND state = 'thread'
      ORDER BY updated_at DESC LIMIT 1
    `).get(repositoryKey, workItemKey) as { receipt_json: string } | undefined);
  }

  insert(receipt: FactoryDispatchReceipt): boolean {
    const sweeps = this.sweep.isDue(receipt.updatedAt);
    const inserted = durable(this.state, () => {
      if (sweeps) {
        this.state.raw.prepare("DELETE FROM factory_dispatch_receipts WHERE updated_at < ?")
          .run(receipt.updatedAt - RECEIPT_RETENTION_MS);
      }
      return this.state.raw.prepare(`
        INSERT INTO factory_dispatch_receipts
          (coordinator_id, dispatch_key, repository_key, work_item, state, updated_at, receipt_json)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
      `).run(
        receipt.coordinatorId, receipt.dispatchKey, receipt.repositoryKey, receipt.workItemKey,
        receipt.state, receipt.updatedAt, JSON.stringify(receipt),
      ).changes === 1;
    });
    if (sweeps) this.sweep.done(receipt.updatedAt);
    return inserted;
  }

  advance(from: FactoryDispatchReceipt["state"], next: FactoryDispatchReceipt): boolean {
    return durable(this.state, () => this.state.raw.prepare(`
      UPDATE factory_dispatch_receipts SET state = ?, updated_at = ?, receipt_json = ?
      WHERE coordinator_id = ? AND dispatch_key = ? AND state = ?
    `).run(
      next.state, next.updatedAt, JSON.stringify(next), next.coordinatorId, next.dispatchKey, from,
    ).changes === 1);
  }
}

export class SqliteFactoryDispatchIntentStore implements FactoryDispatchIntentStore {
  constructor(private readonly state: StateDb) {}

  read(projectKey: string, issueId: string): FactoryDispatchIntent | undefined {
    const row = this.state.raw.prepare(`
      SELECT intent_json FROM factory_dispatch_intents WHERE project_key = ? AND issue_id = ?
    `).get(projectKey, issueId) as { intent_json: string } | undefined;
    return row ? JSON.parse(row.intent_json) as FactoryDispatchIntent : undefined;
  }

  save(intent: FactoryDispatchIntent): void {
    durable(this.state, () => this.state.raw.prepare(`
      INSERT INTO factory_dispatch_intents (project_key, issue_id, dispatch_key, intent_json)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (project_key, issue_id) DO UPDATE SET
        dispatch_key = excluded.dispatch_key, intent_json = excluded.intent_json
    `).run(intent.projectKey, intent.issueId, intent.dispatchKey, JSON.stringify(intent)));
  }

  clear(projectKey: string, issueId: string, dispatchKey: string): void {
    durable(this.state, () => this.state.raw.prepare(`
      DELETE FROM factory_dispatch_intents WHERE project_key = ? AND issue_id = ? AND dispatch_key = ?
    `).run(projectKey, issueId, dispatchKey));
  }
}

export class SqliteFactoryWorkHolderStore implements FactoryWorkHolderStore {
  private readonly sweep = new DailySweep();

  constructor(private readonly state: StateDb) {}

  read(repositoryKey: string, workItemKey: string): FactoryWorkHolder | undefined {
    const row = this.state.raw.prepare(`
      SELECT holder_json FROM factory_work_holders WHERE repository_key = ? AND work_item = ?
    `).get(repositoryKey, workItemKey) as { holder_json: string } | undefined;
    return row ? JSON.parse(row.holder_json) as FactoryWorkHolder : undefined;
  }

  list(repositoryKey: string, limit: number): FactoryWorkHolder[] {
    const rows = this.state.raw.prepare(`
      SELECT holder_json FROM factory_work_holders WHERE repository_key = ? ORDER BY updated_at DESC LIMIT ?
    `).all(repositoryKey, limit) as { holder_json: string }[];
    return rows.map((row) => JSON.parse(row.holder_json) as FactoryWorkHolder);
  }

  merge(holders: readonly FactoryWorkHolder[], now: number): void {
    const isNewer = (holder: FactoryWorkHolder) => {
      const known = this.read(holder.repositoryKey, holder.workItemKey);
      return !known || compareFactoryWorkHolders(holder, known) > 0;
    };
    const newer = holders.filter(isNewer);
    if (!newer.length) return;
    const sweeps = this.sweep.isDue(now);
    durable(this.state, () => {
      if (sweeps) {
        this.state.raw.prepare("DELETE FROM factory_work_holders WHERE updated_at < ?")
          .run(now - RECEIPT_RETENTION_MS);
      }
      const save = this.state.raw.prepare(`
        INSERT INTO factory_work_holders (repository_key, work_item, updated_at, holder_json)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (repository_key, work_item) DO UPDATE SET
          updated_at = excluded.updated_at, holder_json = excluded.holder_json
      `);
      for (const holder of newer) {
        // The batch can name an item twice, and another window can have saved a later entry since the first look.
        if (!isNewer(holder)) continue;
        save.run(holder.repositoryKey, holder.workItemKey, holder.updatedAt, JSON.stringify(holder));
      }
    });
    if (sweeps) this.sweep.done(now);
  }
}
