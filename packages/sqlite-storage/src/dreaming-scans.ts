import type { WorkflowRun } from "@pwragent/owner-core/workflow-graph-engine";
import {
  dreamingScopeFields, isDreamingBuilderKey, type DreamingScan,
} from "@pwragent/shared/automation-savings";
import type { StateDb } from "./state-db";
import { ThreadTodoStore } from "./thread-todo-store";

const recentKey = "dreaming.scans";
const scopeLimit = 16;
type Review = DreamingScan["open"][number];

// Read the pinned outputs before entering the terminal checkpoint transaction.
// No graph content, prompts, quotes, or source files belong in the tab count.
export function completedDreamingScan(run: WorkflowRun, read: (key: string) => unknown) {
  const frame = run.frames[0];
  if (frame?.slug !== "dreaming" || frame.version !== 2 || run.status !== "succeeded"
    || !frame.outputs.scan || !["no_waste", "improvements_ready", "review_ready"].includes(run.exit ?? "")) return;
  const scan = read(frame.outputs.scan) as { cards: { key: string }[]; openKeys?: string[]; sampled?: boolean };
  // An older checkpoint can't tell us whether its sample was complete.
  if (!Array.isArray(scan?.openKeys) || typeof scan.sampled !== "boolean") return;
  const draft = frame.outputs.draft ? read(frame.outputs.draft) as { cards: { key: string }[] } : undefined;
  const keys = new Set([...scan.openKeys, ...scan.cards.map(c => c.key), ...(draft?.cards ?? []).map(c => c.key)]);
  // Eight ranked repairs, two guidance reviews and at most eight decisions.
  if (keys.size > 18) return;
  return { keys: [...keys], sampled: scan.sampled };
}

function recent(state: StateDb): DreamingScan[] {
  return JSON.parse(state.getMeta(recentKey) ?? "[]") as DreamingScan[];
}

function openBuilders(state: StateDb, keys: string[]): Review[] {
  return new ThreadTodoStore(state).verifiedBuilders(keys.filter(isDreamingBuilderKey))
    .flatMap(({ todo, receipt }) => todo.status === "open" && !receipt.claimed && !todo.startedThread
      ? [{ key: todo.key!, todoId: todo.id, actor: { backend: todo.backend, threadId: todo.threadId } }] : []);
}

// Commit with the run, so a stale checkpoint cannot replace another scan.
export function saveDreamingScan(state: StateDb, id: string,
  result: NonNullable<ReturnType<typeof completedDreamingScan>>) {
  const latest = JSON.parse(state.getMeta("dreaming.latest") ?? "null") as {
    id: string; at: number; actor: DreamingScan["actor"]; scope?: unknown;
  } | null;
  if (latest?.id !== id) return;
  const scope = dreamingScopeFields(latest.scope);
  if (!scope) return;
  const { actor, at } = latest;
  const reviews = result.keys.filter(k => /^(?:(?:dreaming|correction)-[a-f0-9]{64}|reflection-[a-f0-9]{16})$/.test(k));
  const cards = reviews.length ? state.raw.prepare(`SELECT todo_id AS todoId, todo_key AS key FROM thread_todos
    WHERE backend = ? AND thread_id = ? AND status = 'open' AND todo_key IN (SELECT value FROM json_each(?))`)
    .all(actor.backend, actor.threadId, JSON.stringify(reviews)) as Omit<Review, "actor">[] : [];
  const open = [...openBuilders(state, result.keys), ...cards.map(card => ({ ...card, actor }))];
  const scan: DreamingScan = { ...scope, actor, at, sampled: result.sampled, open };
  const others = recent(state).filter(s => s.projectKey !== scope.projectKey || s.targetProjectKey !== scope.targetProjectKey);
  state.setMeta(recentKey, JSON.stringify([scan, ...others.slice(0, scopeLimit - 1)]));
}

// Reconcile the last scan with native card state in two bounded reads. An
// unrelated card reusing a dismissed key must never revive an old finding.
export function readDreamingScans(state: StateDb): DreamingScan[] {
  const scans = recent(state);
  const refs = scans.flatMap(scan => scan.open);
  if (!refs.length) return scans;
  const ids = refs.filter(r => !isDreamingBuilderKey(r.key)).map(r => r.todoId);
  const pending = ids.length ? state.raw.prepare(`SELECT todo_id AS todoId, todo_key AS key
    FROM thread_todos WHERE todo_id IN (SELECT value FROM json_each(?)) AND status = 'open'`)
    .all(JSON.stringify(ids)) as Omit<Review, "actor">[] : [];
  const builders = openBuilders(state, refs.map(r => r.key));
  const current = new Map([...pending, ...builders].map(r => [r.todoId, r.key]));
  return scans.map(scan => ({ ...scan, open: scan.open.filter(r => current.get(r.todoId) === r.key) }));
}
