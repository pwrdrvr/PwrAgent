import type { TurnRoutingStorage } from "@pwragent/owner-core/turn-routing-engine";
import {
  parseTurnRoutingRule, type TurnRoutingRule, type TurnRouteDecision,
} from "@pwragent/shared/turn-routing";
import type { StateDb } from "./state-db";

export const TURN_ROUTING_SCHEMA = `
CREATE TABLE IF NOT EXISTS turn_routing_rules (
  version INTEGER PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  rule TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS turn_routing_receipts (
  sequence INTEGER PRIMARY KEY,
  thread_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  decision TEXT NOT NULL
);`;

type Row = { version: number; rule: string };

function decode(row: Row) {
  return { ...parseTurnRoutingRule(JSON.parse(row.rule)), version: row.version };
}

export class TurnRoutingStore implements TurnRoutingStorage {
  constructor(private readonly state: StateDb) {}

  list() {
    const rows = this.state.raw.prepare("SELECT version, rule FROM turn_routing_rules ORDER BY id").all() as Row[];
    return rows.map(decode);
  }

  get(id: string) {
    const row = this.state.raw.prepare("SELECT version, rule FROM turn_routing_rules WHERE id = ?").get(id) as Row | undefined;
    return row && decode(row);
  }

  upsert(input: TurnRoutingRule) {
    const rule = parseTurnRoutingRule(input);
    const json = JSON.stringify(rule);
    const db = this.state.raw;
    return db.transaction(() => {
      const previous = db.prepare("SELECT version, rule FROM turn_routing_rules WHERE id = ?").get(rule.id) as Row | undefined;
      if (previous?.rule === json) return decode(previous);
      if (!previous && (db.prepare("SELECT COUNT(*) FROM turn_routing_rules").pluck().get() as number) >= 128) {
        throw new Error("Routing rule limit reached.");
      }
      // Keep versions unique even after deleting the last rule. This
      // counter advances only with an actual change, in the same commit.
      const version = Number(this.state.getMeta("turn_routing_version") ?? 0) + 1;
      this.state.setMeta("turn_routing_version", String(version));
      db.prepare("INSERT OR REPLACE INTO turn_routing_rules (version, id, rule) VALUES (?, ?, ?)").run(version, rule.id, json);
      return { ...rule, version };
    }).immediate();
  }

  delete(id: string) {
    const db = this.state.raw;
    return db.transaction(() => {
      if (!this.get(id)) return false;
      db.prepare("DELETE FROM turn_routing_rules WHERE id = ?").run(id);
      return true;
    }).immediate();
  }

  record(decision: TurnRouteDecision, threadId: string) {
    if (!decision.matchedRules.length) return;
    const db = this.state.raw;
    db.transaction(() => {
      const result = db.prepare("INSERT INTO turn_routing_receipts (thread_id, created_at, decision) VALUES (?, ?, ?)")
        .run(threadId, Date.now(), JSON.stringify(decision));
      db.prepare("DELETE FROM turn_routing_receipts WHERE sequence <= ?").run(Number(result.lastInsertRowid) - 256);
    })();
  }

  recent() {
    return (this.state.raw.prepare("SELECT decision FROM turn_routing_receipts ORDER BY sequence DESC").pluck().all() as string[])
      .map((json) => JSON.parse(json) as TurnRouteDecision);
  }
}
