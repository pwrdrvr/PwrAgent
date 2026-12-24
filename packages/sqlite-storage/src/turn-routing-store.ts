import { checkRoutingVersion, type TurnRoutingStorage } from "@pwragent/owner-core/turn-routing-engine";
import {
  parseTurnRoutingRule, type TurnRoutingRule, type TurnRouteDecision,
} from "@pwragent/shared/turn-routing";
import { AutomationSavingsStore, type SavingsTurn } from "./automation-savings-store";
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
type RuleSnapshot = { version: string | null; count: number; rules: readonly ReturnType<typeof decode>[] };

function decode(row: Row) {
  return { ...parseTurnRoutingRule(JSON.parse(row.rule)), version: row.version };
}

export class TurnRoutingStore implements TurnRoutingStorage {
  private snapshot?: RuleSnapshot;

  constructor(private readonly state: StateDb) {}

  list() {
    const db = this.state.raw;
    // Every insert or replacement advances the version. A deletion alone
    // changes the count. Read both together so other owners invalidate the
    // snapshot without writes on reads or unrelated receipt commits.
    const stamp = db.prepare(`
      SELECT (SELECT value FROM meta WHERE key = 'turn_routing_version') AS version,
             (SELECT COUNT(*) FROM turn_routing_rules) AS count
    `).get() as Pick<RuleSnapshot, "version" | "count">;
    const previous = this.snapshot;
    if (previous && previous.version === stamp.version && previous.count === stamp.count) return previous.rules;
    const rows = db.prepare("SELECT version, rule FROM turn_routing_rules ORDER BY id").all() as Row[];
    const rules = Object.freeze(rows.map((row) => {
      const rule = decode(row);
      Object.freeze(rule.match);
      Object.freeze(rule.set);
      if (rule.factory) {
        if (rule.factory.usage) Object.freeze(rule.factory.usage);
        Object.freeze(rule.factory);
      }
      if (rule.group) {
        rule.group.forEach(member => Object.freeze(member));
        Object.freeze(rule.group);
      }
      return Object.freeze(rule);
    }));
    // An enclosing transaction may roll back and reuse its version.
    if (!db.inTransaction) this.snapshot = { ...stamp, rules };
    return rules;
  }

  get(id: string) {
    const row = this.state.raw.prepare("SELECT version, rule FROM turn_routing_rules WHERE id = ?").get(id) as Row | undefined;
    return row && decode(row);
  }

  upsert(input: TurnRoutingRule, expectedVersion?: number) {
    const rule = parseTurnRoutingRule(input);
    const json = JSON.stringify(rule);
    const db = this.state.raw;
    return db.transaction(() => {
      const previous = db.prepare("SELECT version, rule FROM turn_routing_rules WHERE id = ?").get(rule.id) as Row | undefined;
      checkRoutingVersion(previous?.version, expectedVersion);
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

  delete(id: string, expectedVersion?: number) {
    const db = this.state.raw;
    return db.transaction(() => {
      const previous = this.get(id);
      checkRoutingVersion(previous?.version, expectedVersion);
      if (!previous) return false;
      db.prepare("DELETE FROM turn_routing_rules WHERE id = ?").run(id);
      return true;
    }).immediate();
  }

  recordDownshift(rule: string, turn: SavingsTurn) {
    const runId = JSON.stringify([turn.backend, turn.threadId, turn.turnId]);
    new AutomationSavingsStore(this.state).record("routing:" + runId, {
      kind: "routing", slug: rule, runId, at: Date.now(), units: 1, measuredMicros: 0, estimatedMicros: 0,
    }, turn);
  }

  record(decision: TurnRouteDecision, threadId: string) {
    if (!decision.matchedRules.length && !decision.trace) return;
    const db = this.state.raw;
    db.transaction(() => {
      const result = db.prepare("INSERT INTO turn_routing_receipts (thread_id, created_at, decision) VALUES (?, ?, ?)")
        .run(threadId, Date.now(), JSON.stringify(decision));
      db.prepare("DELETE FROM turn_routing_receipts WHERE sequence <= ?").run(Number(result.lastInsertRowid) - 256);
    })();
  }

  recentSelections() {
    const rows = this.state.raw.prepare(`
      SELECT sequence, thread_id AS threadId, created_at AS createdAt, decision
      FROM turn_routing_receipts WHERE json_type(decision, '$.trace') = 'object'
      ORDER BY sequence DESC LIMIT 16
    `).all() as { sequence: number; threadId: string; createdAt: number; decision: string }[];
    return rows.map(row => ({ ...row, decision: JSON.parse(row.decision) as TurnRouteDecision }));
  }

  recent() {
    return (this.state.raw.prepare("SELECT decision FROM turn_routing_receipts ORDER BY sequence DESC").pluck().all() as string[])
      .map((json) => JSON.parse(json) as TurnRouteDecision);
  }
}
