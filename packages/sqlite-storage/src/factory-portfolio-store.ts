import type { FactoryPortfolioStore, PortfolioEffort } from "@pwragent/owner-core/factory-portfolio";
import type { FactoryPortfolioGroup } from "@pwragent/shared/factory-portfolio";
import type { FactoryDeliveryLoopIssueInput } from "@pwragent/shared/factory-delivery-loop";
import { SqliteFactoryDeliveryLoopStore } from "./factory-delivery-loop-store";
import type { StateDb } from "./state-db";

export const FACTORY_PORTFOLIO_SCHEMA = `
CREATE TABLE IF NOT EXISTS factory_portfolios (
  name TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL,
  group_json TEXT
);
CREATE TABLE IF NOT EXISTS factory_portfolio_efforts (
  name TEXT NOT NULL,
  effort_id TEXT NOT NULL,
  effort_json TEXT NOT NULL,
  PRIMARY KEY (name, effort_id)
);
`;

export class SqliteFactoryPortfolioStore implements FactoryPortfolioStore {
  readonly loop: SqliteFactoryDeliveryLoopStore;

  constructor(
    private readonly state: StateDb,
    private readonly addDagNode: (key: string, issue: FactoryDeliveryLoopIssueInput) => void,
  ) {
    this.loop = new SqliteFactoryDeliveryLoopStore(state);
  }

  transaction<T>(write: boolean, run: () => T): T {
    const tx = this.state.raw.transaction(run);
    return write ? tx.immediate() : tx.deferred();
  }

  list(): FactoryPortfolioGroup[] {
    const rows = this.state.raw.prepare(
      "SELECT group_json FROM factory_portfolios WHERE group_json IS NOT NULL ORDER BY name",
    ).all() as { group_json: string }[];
    return rows.map(row => JSON.parse(row.group_json));
  }

  group(name: string): FactoryPortfolioGroup | undefined {
    const row = this.state.raw.prepare("SELECT group_json FROM factory_portfolios WHERE name = ?")
      .get(name) as { group_json: string | null } | undefined;
    return row?.group_json ? JSON.parse(row.group_json) : undefined;
  }

  revision(name: string): number {
    const row = this.state.raw.prepare("SELECT revision FROM factory_portfolios WHERE name = ?")
      .get(name) as { revision: number } | undefined;
    return row?.revision ?? 0;
  }

  save(name: string, revision: number, group?: FactoryPortfolioGroup): void {
    this.state.raw.prepare(`
      INSERT INTO factory_portfolios (name, revision, group_json) VALUES (?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET revision = excluded.revision, group_json = excluded.group_json
    `).run(name, revision, group ? JSON.stringify(group) : null);
  }

  recent(name: string): string[] {
    const rows = this.state.raw.prepare(
      "SELECT effort_id FROM factory_portfolio_efforts WHERE name = ? ORDER BY rowid DESC LIMIT 16",
    ).all(name) as { effort_id: string }[];
    return rows.map(row => row.effort_id);
  }

  effort(name: string, id: string): PortfolioEffort | undefined {
    const row = this.state.raw.prepare(
      "SELECT effort_json FROM factory_portfolio_efforts WHERE name = ? AND effort_id = ?",
    ).get(name, id) as { effort_json: string } | undefined;
    return row ? JSON.parse(row.effort_json) : undefined;
  }

  record(name: string, id: string, effort: PortfolioEffort): void {
    this.state.raw.prepare(`
      INSERT INTO factory_portfolio_efforts (name, effort_id, effort_json) VALUES (?, ?, ?)
      ON CONFLICT(name, effort_id) DO UPDATE SET effort_json = excluded.effort_json
    `).run(name, id, JSON.stringify(effort));
  }

  issue(key: string, id: string) {
    return this.loop.readIssue(key, id);
  }

  enqueue(key: string, issue: FactoryDeliveryLoopIssueInput): void {
    this.loop.saveIssuesBatch(key, [issue]);
    this.addDagNode(key, issue);
  }
}
