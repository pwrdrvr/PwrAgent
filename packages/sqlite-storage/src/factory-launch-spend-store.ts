import { FACTORY_LAUNCH_REQUEST_CEILINGS, FactoryDailyLimitReached } from "@pwragent/shared/factory-workflow";
import type { FactoryDailyLimitSource } from "@pwragent/shared/factory-budget";
import type { FactoryLaunchCharges } from "@pwragent/owner-core/factory-day-cost";
import type { StateDb } from "./state-db";

/** One indexed total per project and UTC day. Claims outlive midnight so
 * yesterday's ambiguous dispatch cannot become a fresh authorization. */
export class SqliteFactoryLaunchSpendStore {
  constructor(private readonly state: StateDb) {}

  used(project: string, day: number): number {
    return this.state.raw.prepare("SELECT micros FROM factory_launch_days WHERE project = ? AND day = ?")
      .pluck().get(project, day) as number | undefined ?? 0;
  }

  /**
   * Charges reserved on these UTC days, in the shape every cost view and cap
   * reads. `turns` starts a day earlier, for turns that begin after midnight.
   */
  charges(project: string, fromDay: number, toDay: number): FactoryLaunchCharges {
    const used = this.state.raw.prepare("SELECT COALESCE(SUM(micros), 0) FROM factory_launch_days WHERE project = ? AND day BETWEEN ? AND ?")
      .pluck().get(project, fromDay, toDay) as number;
    const rows = this.state.raw.prepare(`
      SELECT thread, day, reserved_at AS at, actual, reserved, kind
      FROM factory_launch_spend INDEXED BY factory_launch_spend_day
      WHERE project = ? AND day BETWEEN ? AND ? AND kind <> 'unsent'
    `).all(project, fromDay - 1, toDay) as {
      thread: string; day: number; at: number | null; actual: number | null; reserved: number; kind: string;
    }[];
    return {
      usedMicros: used,
      heldMicros: rows.reduce((sum, row) => sum + (row.actual === null && row.day >= fromDay ? row.reserved : 0), 0),
      turns: rows.filter((row) => row.kind !== "decision").map((row) => ({
        threadRef: row.thread, day: row.day, micros: row.actual ?? row.reserved, ...(row.at === null ? {} : { at: row.at }),
      })),
    };
  }

  read(project: string, claim: string) {
    return this.state.raw.prepare("SELECT day, reserved, actual FROM factory_launch_spend WHERE project = ? AND claim = ?")
      .get(project, claim) as { day: number; reserved: number; actual: number | null } | undefined;
  }

  reserve(input: {
    project: string; day: number; claim: string; plan: string; thread: string; kind: string;
    reserved: number; limit: number;
    at?: number;
    /**
     * Everything Factory has used today, this ledger's charges included. It is
     * read inside the transaction, so no other process can charge in between.
     */
    readUsed?: () => number;
    limitNote?: string;
    /** The setting that supplied `limit`, for the refusal's explanation. */
    limitSource?: FactoryDailyLimitSource;
    /**
     * True only for operator-approved subscription unlimited coding turns (never decision calls).
     * Skips the daily dollar comparison while still enforcing claim idempotency, prior overruns,
     * and non-dollar daily thread/turn ceilings.
     */
    skipDollarLimit?: boolean;
  }) {
    const { project, day, claim, plan, thread, kind, reserved, limit, at, readUsed, limitNote, limitSource, skipDollarLimit } = input;
    // A refusal for dollars carries the amounts it compared, so its explanation needs no second read.
    const refused = (message: string, dollars?: "spent" | "turn", used = 0) =>
      new FactoryDailyLimitReached(message, (day + 1) * 86_400_000, dollars, dollars && limitNote, dollars && {
        needUsd: reserved / 1_000_000, remainingUsd: Math.max(0, limit - used) / 1_000_000, limitUsd: limit / 1_000_000,
        ...(limitSource ? { source: limitSource } : {}),
      });
    this.write(() => {
      if (this.read(project, claim)) throw new Error("Factory charge already claimed");
      // Looking up by project alone scans every past charge before the first overrun.
      const excess = this.state.raw.prepare("SELECT 1 FROM factory_launch_spend INDEXED BY factory_launch_overrun WHERE project = ? AND plan = ? AND actual > reserved LIMIT 1")
        .get(project, plan);
      if (excess) throw new Error("This provider plan exceeded its bound. Review its cost guarantee before using a new plan.");
      let total: number | undefined;
      if (skipDollarLimit) {
        if (kind === "decision" || reserved !== 0) {
          throw new Error("Only zero-reservation coding turns may bypass the Factory daily dollar limit");
        }
        if (!(limit > 0)) {
          throw refused("Factory daily budget exceeded", "spent", 0);
        }
      } else {
        total = this.used(project, day) + reserved;
        const used = Math.max(total - reserved, readUsed?.() ?? 0);
        if (reserved > limit) throw refused("One turn can cost more than the daily limit", "turn", used);
        if (used + reserved > limit) throw refused("Factory daily budget exceeded", "spent", used);
      }
      const prior = this.state.raw.prepare("SELECT turns, decisions FROM factory_launch_threads WHERE project = ? AND day = ? AND thread = ?")
        .get(project, day, thread) as { turns: number; decisions: number } | undefined;
      if (!prior) {
        const count = this.state.raw.prepare("SELECT count(*) FROM factory_launch_threads WHERE project = ? AND day = ?")
          .pluck().get(project, day) as number;
        if (count >= FACTORY_LAUNCH_REQUEST_CEILINGS.threadsPerProjectDay) throw refused("Factory daily thread limit reached");
      }
      const turns = (prior?.turns ?? 0) + Number(kind !== "decision");
      const decisions = (prior?.decisions ?? 0) + Number(kind === "decision");
      if (turns > FACTORY_LAUNCH_REQUEST_CEILINGS.turnsPerThreadDay) throw refused("Factory daily turn limit reached for this thread");
      if (decisions > FACTORY_LAUNCH_REQUEST_CEILINGS.decisionsPerThreadDay) throw refused("Factory daily decision limit reached for this thread");
      this.state.raw.prepare(`INSERT INTO factory_launch_threads(project, day, thread, turns, decisions) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(project, day, thread) DO UPDATE SET turns = excluded.turns, decisions = excluded.decisions`)
        .run(project, day, thread, turns, decisions);
      if (skipDollarLimit) {
        this.state.raw.prepare(`INSERT INTO factory_launch_spend(project, claim, plan, thread, kind, day, reserved, actual, reserved_at)
          VALUES (?, ?, ?, ?, ?, ?, 0, 0, ?)`).run(project, claim, plan, thread, kind, day, at ?? null);
      } else {
        this.state.raw.prepare(`INSERT INTO factory_launch_spend(project, claim, plan, thread, kind, day, reserved, reserved_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(project, claim, plan, thread, kind, day, reserved, at ?? null);
        this.state.raw.prepare(`INSERT INTO factory_launch_days(project, day, micros) VALUES (?, ?, ?)
          ON CONFLICT(project, day) DO UPDATE SET micros = excluded.micros`).run(project, day, total!);
      }
    });
  }

  /** Only the original zero-cost reservation's caller can prove a pre-submit refusal.
   * Retain the claim tombstone so even a lost journal cannot re-admit the same charge. */
  returnUnsentSlot(project: string, claim: string, thread: string, day: number, kind: string) {
    this.write(() => {
      const db = this.state.raw;
      if (kind === "decision" || kind === "unsent" || db.prepare(`
        UPDATE factory_launch_spend SET kind = 'unsent'
        WHERE project = ? AND claim = ? AND thread = ? AND day = ? AND kind = ? AND reserved = 0 AND actual = 0
      `).run(project, claim, thread, day, kind).changes !== 1) throw new Error("Factory reservation changed");
      if (db.prepare(`
        UPDATE factory_launch_threads SET turns = turns - 1 WHERE project = ? AND day = ? AND thread = ? AND turns > 0
      `).run(project, day, thread).changes !== 1) throw new Error("Factory turn count changed");
      db.prepare(`
        DELETE FROM factory_launch_threads WHERE project = ? AND day = ? AND thread = ? AND turns = 0 AND decisions = 0
      `).run(project, day, thread);
    });
  }

  settle(project: string, claim: string, actual: number) {
    return this.write(() => {
      const row = this.read(project, claim);
      if (!row || (row.actual !== null && row.actual !== actual)) throw new Error("Conflicting Factory charge");
      if (row.actual === null) {
        this.state.raw.prepare("UPDATE factory_launch_spend SET actual = ? WHERE project = ? AND claim = ?")
          .run(actual, project, claim);
        if (actual !== row.reserved) {
          this.state.raw.prepare("UPDATE factory_launch_days SET micros = micros + ? WHERE project = ? AND day = ?")
            .run(actual - row.reserved, project, row.day);
        }
      }
      return actual <= row.reserved;
    });
  }

  private write<T>(fn: () => T) {
    const db = this.state.raw;
    const previous = db.pragma("synchronous", { simple: true }) as number;
    db.pragma("synchronous = FULL");
    try { return db.transaction(fn).immediate(); }
    finally { db.pragma(`synchronous = ${previous}`); }
  }
}
