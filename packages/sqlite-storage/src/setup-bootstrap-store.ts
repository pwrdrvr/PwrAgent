import type { SetupThread } from "@pwragent/shared/setup-proposal";
import type { StateDb } from "./state-db";

// This is a provider submission fence, not a role or an authorization.
// A missing acknowledgement is ambiguous forever, including across lease
// changes. Neither a new caller nor a new proposal can clear the fence.
// An acknowledged worker is not ambiguous. An operator-approved proposal may
// replace that exact worker, which starts a new fence in the same row.
export const SETUP_BOOTSTRAP_SCHEMA = `
  CREATE TABLE IF NOT EXISTS setup_bootstrap (
    project TEXT PRIMARY KEY, machine TEXT NOT NULL, instance TEXT NOT NULL,
    proposal TEXT NOT NULL, version INTEGER NOT NULL, backend TEXT NOT NULL,
    thread TEXT, UNIQUE(backend, thread)
  ) WITHOUT ROWID;
`;

type Reservation = {
  project: string;
  machine: string;
  instance: string;
  proposal: string;
  version: number;
  backend: SetupThread["backend"];
};

export class SetupBootstrapStore {
  constructor(private readonly state: StateDb) {}

  read(project: string) {
    return this.state.raw.prepare(`SELECT machine, instance, backend, thread AS threadId
      FROM setup_bootstrap WHERE project = ?`).get(project) as
      | { machine: string; instance: string; backend: SetupThread["backend"]; threadId: string | null }
      | undefined;
  }

  reserve(key: Reservation, authorize: () => void, replaces?: SetupThread) {
    const db = this.state.raw;
    if (db.inTransaction) throw new Error("Setup requires a durable provider reservation.");
    db.transaction(() => {
      authorize();
      if (replaces) {
        if (db.prepare(`UPDATE setup_bootstrap SET proposal = @proposal, version = @version, backend = @backend, thread = NULL
          WHERE project = @project AND machine = @machine AND instance = @instance
          AND backend = @oldBackend AND thread = @oldThread`)
          .run({ ...key, oldBackend: replaces.backend, oldThread: replaces.threadId }).changes !== 1) {
          throw new Error("The recorded setup worker changed.");
        }
        return;
      }
      db.prepare(`INSERT INTO setup_bootstrap (project, machine, instance, proposal, version, backend)
        VALUES (@project, @machine, @instance, @proposal, @version, @backend)`).run(key);
    }).immediate();
  }

  /** Called only inside AssignedAgentStore.start's lineage + empty ceiling transaction. */
  bind(key: Reservation, child: SetupThread) {
    const db = this.state.raw;
    if (!db.inTransaction || child.backend !== key.backend || !child.threadId.trim()
      || db.prepare(`UPDATE setup_bootstrap SET thread = @thread WHERE project = @project
        AND machine = @machine AND instance = @instance AND proposal = @proposal AND version = @version
        AND backend = @backend AND thread IS NULL`).run({ ...key, thread: child.threadId }).changes !== 1) {
      throw new Error("Setup worker acceptance did not match the reservation.");
    }
  }
}
