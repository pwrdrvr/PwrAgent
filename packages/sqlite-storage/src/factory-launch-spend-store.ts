import { FACTORY_LAUNCH_REQUEST_CEILINGS, FactoryDailyLimitReached } from "@pwragent/shared/factory-workflow";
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

  /** Charges reserved on these UTC days, in the shape every cost view and cap reads. */
  charges(project: string, fromDay: number, toDay: number): FactoryLaunchCharges {
    const used = this.state.raw.prepare("SELECT COALESCE(SUM(micros), 0) FROM factory_launch_days WHERE project = ? AND day BETWEEN ? AND ?")
      .pluck().get(project, fromDay, toDay) as number;
    const rows = this.state.raw.prepare(`
      SELECT thread, SUM(CASE WHEN actual IS NULL THEN reserved ELSE 0 END) AS held,
        SUM(CASE WHEN kind != 'decision' THEN COALESCE(actual, reserved) ELSE 0 END) AS turns
      FROM factory_launch_spend INDEXED BY factory_launch_spend_day
      WHERE project = ? AND day BETWEEN ? AND ? GROUP BY thread
    `).all(project, fromDay, toDay) as { thread: string; held: number; turns: number }[];
    return {
      usedMicros: used,
      heldMicros: rows.reduce((sum, row) => sum + row.held, 0),
      turnMicrosByThread: new Map(rows.map((row) => [row.thread, row.turns])),
    };
  }

  read(project: string, claim: string) {
    return this.state.raw.prepare("SELECT day, reserved, actual FROM factory_launch_spend WHERE project = ? AND claim = ?")
      .get(project, claim) as { day: number; reserved: number; actual: number | null } | undefined;
  }

  reserve(input: {
    project: string; day: number; claim: string; plan: string; thread: string; kind: string;
    reserved: number; limit: number;
    /** Factory cost today that this ledger does not hold. It uses up the limit but is not a charge here. */
    other?: number;
    limitNote?: string;
  }) {
    const { project, day, claim, plan, thread, kind, reserved, limit, other = 0, limitNote } = input;
    const refused = (message: string, dollars?: "spent" | "turn") =>
      new FactoryDailyLimitReached(message, (day + 1) * 86_400_000, dollars, dollars && limitNote);
    this.write(() => {
      if (this.read(project, claim)) throw new Error("Factory charge already claimed");
      // Looking up by project alone scans every past charge before the first overrun.
      const excess = this.state.raw.prepare("SELECT 1 FROM factory_launch_spend INDEXED BY factory_launch_overrun WHERE project = ? AND plan = ? AND actual > reserved LIMIT 1")
        .get(project, plan);
      if (excess) throw new Error("This provider plan exceeded its bound. Review its cost guarantee before using a new plan.");
      const total = this.used(project, day) + reserved;
      if (reserved > limit) throw refused("One turn can cost more than the daily limit", "turn");
      if (total + other > limit) throw refused("Factory daily budget exceeded", "spent");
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
      this.state.raw.prepare(`INSERT INTO factory_launch_spend(project, claim, plan, thread, kind, day, reserved)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(project, claim, plan, thread, kind, day, reserved);
      this.state.raw.prepare(`INSERT INTO factory_launch_days(project, day, micros) VALUES (?, ?, ?)
        ON CONFLICT(project, day) DO UPDATE SET micros = excluded.micros`).run(project, day, total);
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
