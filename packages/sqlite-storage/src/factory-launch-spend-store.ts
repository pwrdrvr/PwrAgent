import type { StateDb } from "./state-db";

/** One indexed total per project and UTC day. Claims outlive midnight so
 * yesterday's ambiguous dispatch cannot become a fresh authorization. */
export class SqliteFactoryLaunchSpendStore {
  constructor(private readonly state: StateDb) {}

  used(project: string, day: number): number {
    return this.state.raw.prepare("SELECT micros FROM factory_launch_days WHERE project = ? AND day = ?")
      .pluck().get(project, day) as number | undefined ?? 0;
  }

  read(project: string, claim: string) {
    return this.state.raw.prepare("SELECT day, reserved, actual FROM factory_launch_spend WHERE project = ? AND claim = ?")
      .get(project, claim) as { day: number; reserved: number; actual: number | null } | undefined;
  }

  reserve(project: string, day: number, claim: string, plan: string, reserved: number, limit: number) {
    this.write(() => {
      if (this.read(project, claim)) throw new Error("Factory charge already claimed");
      const excess = this.state.raw.prepare("SELECT 1 FROM factory_launch_spend WHERE project = ? AND plan = ? AND actual > reserved LIMIT 1")
        .get(project, plan);
      if (excess) throw new Error("This provider plan exceeded its bound. Review its cost guarantee before using a new plan.");
      const total = this.used(project, day) + reserved;
      if (total > limit) throw new Error("Factory daily budget exceeded");
      this.state.raw.prepare("INSERT INTO factory_launch_spend(project, claim, plan, day, reserved) VALUES (?, ?, ?, ?, ?)")
        .run(project, claim, plan, day, reserved);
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
