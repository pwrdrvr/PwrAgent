import { createHash } from "node:crypto";
import type { ThreadToolInvocationRecord } from "@pwragent/shared/contracts/normalized-app-server";
import type { StateDb } from "./state-db";

type Procedure = { slug: string; at: number; tokens: number; success: number };
type Family = Procedure & { source: "tool"; retries: number; errors: number };
type Control = Pick<Family, "slug" | "at" | "tokens"> & { backend: string; threadId: string; turnId: string };
// Ordinary completions must not wake the SQLite writer. Keep a bounded
// owner-local sample of controls and send it only to the Dreaming worker.
const controls = new WeakMap<StateDb["raw"], Map<string, Control>>();
const controlLimit = 2048;

export function toolControls(db: StateDb["raw"]) {
  return Array.from(controls.get(db)?.values() ?? []);
}

type Turn = {
  positions: Map<string, number>;
  incidents: Set<string>;
  previous?: { family: string; completed: boolean; failedDigest?: string };
  procedures: Map<string, Procedure>;
  families: Map<string, Family>;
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
      turn = { positions: new Map(), incidents: new Set(), procedures: new Map(), families: new Map() };
      this.active.set(key, turn);
    }
    if (incident) turn.incidents.add(row.itemId);
    if (turn.positions.has(row.itemId)) return;
    turn.positions.set(row.itemId, turn.positions.size);

    const previous = turn.previous;
    const family = familyOf(row);
    const completed = row.status === "completed" || (row.status === "failed"
      && row.normalizedCommand?.startsWith("rg ") === true && row.exitCode === 1 && row.errorLines === 0);
    if (!family || (!completed && row.status !== "failed")) {
      turn.previous = undefined;
      return;
    }
    // Only the immediately preceding failed call is eligible for a retry.
    // The ephemeral equality check never enters a summary or control.
    const command = row.normalizedCommand;
    const digest = (!completed || previous?.failedDigest) && command && command.length <= 512
      ? createHash("sha256").update(command).digest("hex") : undefined;
    turn.previous = { family, completed, failedDigest: completed ? undefined : digest };
    const stats = turn.families.get(family) ?? {
      source: "tool", slug: family, at: 0, tokens: 0, success: 1, retries: 0, errors: 0,
    };
    stats.at = Math.max(stats.at, row.observedAt);
    stats.tokens += row.estimatedOutputTokens;
    if (!completed) stats.success = 0;
    if (row.errorLines > 0) stats.errors = 1;
    if (digest && previous?.failedDigest === digest) stats.retries = 1;
    turn.families.set(family, stats);
    if (!previous || previous.family === family) return;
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
    const families = [...turn.families.values()];
    if (turn.incidents.size || turn.procedures.size || families.some(f => !f.success || f.errors)) {
      // Only incident IDs and per-family aggregates survive the turn.
      const replays = Array.from(turn.incidents, id => [id, laterTrips(turn, id)]);
      db.prepare(`INSERT INTO thread_tool_turn_summaries (backend, thread_id, turn_id, replays, procedures)
        VALUES (?, ?, ?, ?, ?) ON CONFLICT(backend, thread_id, turn_id) DO NOTHING`)
        .run(backend, threadId, turnId, JSON.stringify(replays), JSON.stringify([...turn.procedures.values(), ...families]));
    } else if (families.length) {
      const recent = controls.get(db) ?? new Map<string, Control>();
      controls.set(db, recent);
      for (const { slug, at, tokens } of families) {
        const id = JSON.stringify([backend, threadId, turnId, slug]);
        if (recent.has(id)) continue;
        if (recent.size >= controlLimit) recent.delete(recent.keys().next().value!);
        recent.set(id, { backend, threadId, turnId, slug, at, tokens });
      }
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
