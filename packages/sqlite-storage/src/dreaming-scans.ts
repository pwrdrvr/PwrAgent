import type { WorkflowRun } from "@pwragent/owner-core/workflow-graph-engine";
import { validCitation } from "@pwragent/owner-core/dreaming-corrections";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import {
  dreamingScopeFields, isDreamingBuilderKey, type DreamingActor, type DreamingScan,
} from "@pwragent/shared/automation-savings";
import type { StateDb } from "./state-db";
import { ThreadTodoStore } from "./thread-todo-store";

const recentKey = "dreaming.scans";
const scopeLimit = 16;
type Review = DreamingScan["open"][number];
type StoredReview = Review & { citations?: DreamingActor[]; projectKey?: string };
type StoredScan = Omit<DreamingScan, "open"> & { open: StoredReview[] };
type Evidence = { key: string; citations?: unknown; evidence?: { citations?: unknown } };

function citationsOf(value: unknown): DreamingActor[] {
  if (!Array.isArray(value)) return [];
  const refs: DreamingActor[] = [];
  for (const item of value.slice(0, 4)) {
    const { backend, threadId } = item ?? {};
    if (typeof backend !== "string" || !isAppServerBackendKind(backend)
      || typeof threadId !== "string" || !validCitation(threadId)) continue;
    if (!refs.some(ref => ref.backend === backend && ref.threadId === threadId)) refs.push({ backend, threadId });
  }
  return refs;
}

// Recover evidence before dispatch from the admitted scan output. The
// classifier, card text and the calling Agent cannot supply source addresses.
export function deliveryCitations(output: unknown, key: string) {
  const scan = output as { cards?: Evidence[]; inputs?: Evidence[] };
  const item = [...scan.cards ?? [], ...scan.inputs ?? []].find(entry => entry.key === key);
  return citationsOf(item?.citations ?? item?.evidence?.citations);
}

function reviewId({ actor, todoId, key }: Review) {
  return JSON.stringify([actor.backend, actor.threadId, todoId, key]);
}

// Read the pinned outputs before entering the terminal checkpoint transaction.
// No graph content, prompts, quotes, or source files belong in the tab count.
export function completedDreamingScan(run: WorkflowRun, read: (key: string) => unknown) {
  const frame = run.frames[0];
  if (frame?.slug !== "dreaming" || frame.version !== 2 || run.status !== "succeeded"
    || !frame.outputs.scan || !["no_waste", "improvements_ready", "review_ready"].includes(run.exit ?? "")) return;
  const scan = read(frame.outputs.scan) as { cards: Evidence[]; inputs?: Evidence[]; openKeys?: string[]; sampled?: boolean };
  // An older checkpoint can't tell us whether its sample was complete.
  if (!Array.isArray(scan?.openKeys) || typeof scan.sampled !== "boolean") return;
  const draft = frame.outputs.draft ? read(frame.outputs.draft) as { cards: { key: string }[] } : undefined;
  const keys = new Set([...scan.openKeys, ...scan.cards.map(c => c.key), ...(draft?.cards ?? []).map(c => c.key)]);
  // Eight ranked repairs, two guidance reviews, two repeats and eight decisions.
  if (keys.size > 20) return;
  const offers = frame.outputs.offer ? read(frame.outputs.offer) : undefined;
  const omitted = Array.isArray(offers) && offers.some(item => item?.value?.omitted === true);
  // The source is the owner's pinned observation, never text from the
  // classifier, to-do, or diff. Store no titles, commands or conversation.
  const citations = new Map<string, DreamingActor[]>();
  for (const item of [...scan.cards, ...scan.inputs ?? []]) {
    if (!keys.has(item.key) || !(isDreamingBuilderKey(item.key) || /^correction-[a-f0-9]{64}$/.test(item.key))) continue;
    const refs = citationsOf(item.citations ?? item.evidence?.citations);
    if (refs.length) citations.set(item.key, refs);
  }
  return { keys: [...keys], sampled: scan.sampled || omitted, citations };
}

function recent(state: StateDb): StoredScan[] {
  return JSON.parse(state.getMeta(recentKey) ?? "[]") as StoredScan[];
}

function openBuilders(state: StateDb, keys: string[]): StoredReview[] {
  return new ThreadTodoStore(state).verifiedBuilders(keys.filter(isDreamingBuilderKey))
    .flatMap(({ todo, receipt }) => todo.status === "open" && !receipt.claimed && !todo.startedThread
      ? [{ key: todo.key!, todoId: todo.id, actor: { backend: todo.backend, threadId: todo.threadId },
        projectKey: receipt.projectKey ?? undefined }] : []);
}

const reviewLimit = 40;

// The native insert can outlive a failed workflow. Read one more than
// the display limit from the open-only scope index on every successful run.
function outstandingReviews(state: StateDb, scope: string): StoredReview[] {
  const rows = state.raw.prepare(`SELECT todo_id AS todoId, backend, thread_id AS threadId,
      todo_key AS key, dreaming_review_json AS receipt
    FROM thread_todos WHERE status = 'open' AND dreaming_review_json IS NOT NULL
      AND json_extract(dreaming_review_json, '$.scope') = ? AND action_json IS NULL
      AND backend = json_extract(dreaming_review_json, '$.backend')
      AND thread_id = json_extract(dreaming_review_json, '$.threadId')
      AND todo_key = json_extract(dreaming_review_json, '$.key')
    ORDER BY created_at DESC, todo_id LIMIT ?`).all(scope, reviewLimit + 1) as
      (DreamingActor & { todoId: string; key: string; receipt: string })[];
  return rows.map(({ todoId, key, backend, threadId, receipt }) => {
    const { projectKey, citations } = JSON.parse(receipt);
    return { todoId, key, actor: { backend, threadId }, projectKey, citations: citationsOf(citations) };
  });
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
  const open = new Map<string, StoredReview>();
  for (const row of [...openBuilders(state, result.keys), ...cards.map(card => ({ ...card, actor }))]) {
    open.set(reviewId(row), row);
  }
  if (!scope.targetProjectKey) {
    for (const row of outstandingReviews(state, scope.projectKey ?? "")) open.set(reviewId(row), row);
  }
  const prior = recent(state);
  const saved = new Map(prior.flatMap(scan => scan.open.map(row => [reviewId(row), row.citations] as const)));
  // Guidance and corrections drop out of ranking once offered. Preserve
  // outstanding reviews only for the same scope, original actor, card and key.
  const previous = prior.find(s => s.projectKey === scope.projectKey && s.targetProjectKey === scope.targetProjectKey);
  const outstanding = previous?.open.filter(row => /^(correction|reflection)-/.test(row.key));
  if (previous && outstanding?.length) {
    const live = new Set(reconcileScans(state, [{ ...previous, open: outstanding }])[0]!.open.map(reviewId));
    for (const row of outstanding) {
      const identity = reviewId(row);
      if (live.has(identity) && !open.has(identity)) open.set(identity, row);
    }
  }
  const scan: StoredScan = {
    ...scope, actor, at, sampled: result.sampled || open.size > reviewLimit,
    open: [...open.values()].slice(0, reviewLimit).map(row => {
      const citations = row.citations ?? saved.get(reviewId(row)) ?? result.citations.get(row.key);
      return citations ? { ...row, citations } : row;
    }),
  };
  const others = prior.filter(s => s.projectKey !== scope.projectKey || s.targetProjectKey !== scope.targetProjectKey);
  state.setMeta(recentKey, JSON.stringify([scan, ...others.slice(0, scopeLimit - 1)]));
}

// Reconcile the last scan with native card state in two bounded reads. An
// unrelated card reusing a dismissed key must never revive an old finding.
export function readDreamingScans(state: StateDb): DreamingScan[] {
  return reconcileScans(state, recent(state));
}

function reconcileScans(state: StateDb, scans: StoredScan[]): DreamingScan[] {
  const refs = scans.flatMap(scan => scan.open);
  if (!refs.length) return scans;
  const ids = refs.filter(r => !isDreamingBuilderKey(r.key)).map(r => r.todoId);
  const pending = ids.length ? state.raw.prepare(`SELECT todo_id AS todoId, todo_key AS key, backend, thread_id AS threadId
    FROM thread_todos WHERE todo_id IN (SELECT value FROM json_each(?)) AND status = 'open'`)
    .all(JSON.stringify(ids)) as (Omit<Review, "actor"> & DreamingActor)[] : [];
  const builders = openBuilders(state, refs.map(r => r.key));
  const current = new Set(builders.map(reviewId));
  for (const row of pending) current.add(reviewId({ ...row, actor: row }));
  return scans.map(scan => ({ ...scan, open: scan.open.flatMap(({ key, todoId, actor }) =>
    current.has(reviewId({ key, todoId, actor })) ? [{ key, todoId, actor }] : []) }));
}

/** Only project sources for cards in this live, reconciled snapshot. */
export function readDreamingReviewSources(state: StateDb, scans: DreamingScan[]) {
  const visible = new Set(scans.flatMap(scan => scan.open.map(reviewId)));
  if (!visible.size) return [];
  return recent(state).flatMap(scan => scan.open.flatMap(({ citations, projectKey, ...ref }) => {
    if (!citations?.length || !visible.delete(reviewId(ref))) return [];
    return [{ ref, projectKey: projectKey ?? scan.projectKey, citations: citationsOf(citations) }];
  }));
}
