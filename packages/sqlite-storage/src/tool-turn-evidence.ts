import type { ThreadToolInvocationRecord } from "@pwragent/shared/contracts/normalized-app-server";
import type { StateDb } from "./state-db";

type Procedure = { slug: string; at: number; tokens: number; success: number };
type Turn = {
  positions: Map<string, number>;
  incidents: Set<string>;
  previous?: { family: string; completed: boolean };
  procedures: Map<string, Procedure>;
};

// Keep the same closed vocabulary as the legacy savingsSignalsSql projection.
// Neither arguments nor paths belong in Dreaming evidence.
function familyOf({ normalizedCommand: cmd = "", category }: ThreadToolInvocationRecord) {
  if (cmd === "git diff" || cmd.startsWith("git diff ")) return "git-diff";
  for (const prefix of ["git status", "git log", "pnpm test", "pnpm lint", "pnpm typecheck"]) {
    if (cmd.startsWith(prefix)) return prefix.replace(" ", "-");
  }
  for (const name of ["rg", "sed", "cat"]) {
    if (cmd.startsWith(name + " ")) return name;
  }
  return ["file-io", "search", "build-test", "git"].includes(category) ? category : undefined;
}

function scope(backend: string, threadId: string, turnId: string) {
  return JSON.stringify([backend, threadId, turnId]);
}

function laterTrips(turn: Turn, id: string) {
  const position = turn.positions.get(id);
  return position === undefined ? undefined : turn.positions.size - position - 1;
}

export class ToolTurnEvidence {
  private readonly active = new Map<string, Turn>();

  observe(row: ThreadToolInvocationRecord, incident: boolean) {
    if (!row.turnId) return;
    const key = scope(row.backend, row.threadId, row.turnId);
    let turn = this.active.get(key);
    if (!turn) {
      // Bound abandoned turns when a backend disconnects without a terminal.
      if (this.active.size >= 1024) this.active.delete(this.active.keys().next().value!);
      turn = { positions: new Map(), incidents: new Set(), procedures: new Map() };
      this.active.set(key, turn);
    }
    if (incident) turn.incidents.add(row.itemId);
    if (turn.positions.has(row.itemId)) return;
    turn.positions.set(row.itemId, turn.positions.size);

    const previous = turn.previous;
    const family = familyOf(row);
    const completed = row.status === "completed";
    turn.previous = family && (completed || row.status === "failed") ? { family, completed } : undefined;
    if (!previous || !turn.previous || previous.family === family) return;
    const slug = previous.family + "_then_" + family;
    const pair = turn.procedures.get(slug) ?? { slug, at: 0, tokens: 0, success: 1 };
    pair.at = Math.max(pair.at, row.observedAt);
    pair.tokens += row.estimatedOutputTokens;
    if (!previous.completed || !completed) pair.success = 0;
    turn.procedures.set(slug, pair);
  }

  // Polls can become incidents several completions after their position was
  // recorded. Mark them without counting another trip or changing adjacency.
  retain(row: ThreadToolInvocationRecord) {
    if (!row.turnId) return;
    const turn = this.active.get(scope(row.backend, row.threadId, row.turnId));
    if (turn?.positions.has(row.itemId)) turn.incidents.add(row.itemId);
  }

  finish(db: StateDb["raw"], backend: string, threadId: string, turnId: string) {
    const key = scope(backend, threadId, turnId);
    const turn = this.active.get(key);
    if (!turn) return;
    if (turn.incidents.size || turn.procedures.size) {
      // Only incident IDs and per-family aggregates survive the turn.
      const replays = Array.from(turn.incidents, id => [id, laterTrips(turn, id)]);
      db.prepare(`INSERT INTO thread_tool_turn_summaries (backend, thread_id, turn_id, replays, procedures)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(backend, thread_id, turn_id) DO NOTHING`)
        .run(backend, threadId, turnId, JSON.stringify(replays), JSON.stringify([...turn.procedures.values()]));
    }
    this.active.delete(key);
  }

  decorate(db: StateDb["raw"], backend: string, threadId: string, rows: ThreadToolInvocationRecord[]) {
    const ids = new Set(rows.flatMap(row => row.turnId && row.source !== "history" ? [row.turnId] : []));
    if (!ids.size) return rows;
    const saved = db.prepare(`
      SELECT t.turn_id, t.replays FROM json_each(?) ids CROSS JOIN thread_tool_turn_summaries t
      WHERE t.backend = ? AND t.thread_id = ? AND t.turn_id = ids.value
    `).all(JSON.stringify([...ids]), backend, threadId) as { turn_id: string; replays: string }[];
    const byTurn = new Map(saved.map(row => [row.turn_id, new Map<string, number>(JSON.parse(row.replays))]));
    for (const row of rows) {
      if (!row.turnId || row.source === "history") continue;
      const turn = this.active.get(scope(backend, threadId, row.turnId));
      const count = byTurn.get(row.turnId)?.get(row.itemId) ?? (turn && laterTrips(turn, row.itemId));
      if (count !== undefined) row.laterTripCount = count;
    }
    return rows;
  }
}
