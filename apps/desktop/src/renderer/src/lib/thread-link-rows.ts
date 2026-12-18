import {
  NAVIGATION_QUERY_PROTOCOL_VERSION,
  type NavigationRow,
  type NavigationThreadSummary,
} from "@pwragent/shared/contracts/navigation";
import { type AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { type FederationRemoteTarget } from "@pwragent/shared/contracts/federation";
import type { DesktopApi } from "./desktop-api";

type Target = { backend: AppServerBackendKind; threadId: string; instanceId?: string };
type Api = Pick<DesktopApi, "getNavigationQueryPage" | "getNavigationSelectedDetail">;
export type ThreadLinkRow = (NavigationRow | NavigationThreadSummary) & { archiveIdentity?: "present" | "archived" };
type Entry = { expiresAt: number; passive?: boolean; promise: Promise<ThreadLinkRow | undefined> };
type PendingReads = { latest: Entry; count: number };
type RowCache = { settled: Map<string, Entry>; pending: Map<string, PendingReads> };
const caches = new WeakMap<Api, RowCache>();
const detailCaches = new WeakMap<Api, RowCache>();
const MAX_ROWS = 256;
const MISSING_TTL_MS = 15_000;
const FACTS_TTL_MS = 30_000;

// A merge can outlive the row it started from. Compare owner observations
// against that capture even when a later lookup reuses a previously cached row.
let titleGeneration = 0;
const observedTitles = new WeakMap<{ title: string }, number>();

export function captureThreadTitleGeneration(): number {
  return ++titleGeneration;
}

export function threadTitleGeneration(value: { title: string } | undefined): number {
  return value ? observedTitles.get(value) ?? 0 : 0;
}

export function observeThreadTitle<T extends { title: string }>(value: T, generation = titleGeneration): T {
  observedTitles.set(value, generation);
  return value;
}

function rowKey(target: Target, owner: FederationRemoteTarget | undefined): string {
  return JSON.stringify([owner?.instanceId ?? null, target.backend, target.threadId]);
}

async function readOwnerDetail(
  api: Api,
  { backend, threadId }: Target,
  owner: FederationRemoteTarget | undefined,
): Promise<ThreadLinkRow | undefined> {
  if (!api.getNavigationSelectedDetail) return undefined;
  const detail = await api.getNavigationSelectedDetail({
    protocol: NAVIGATION_QUERY_PROTOCOL_VERSION,
    lookup: "thread-link",
    ref: { backend, threadId },
    ...(owner ? { federationTarget: owner } : {}),
  });
  if (detail.lookup === "thread-link" && detail.readiness === "ready"
    && detail.ref.backend === backend && detail.ref.threadId === threadId
    && detail.ref.ownerInstanceId === owner?.instanceId) {
    if (detail.identity === "unresolved" || detail.identity === "deleted") return undefined;
    if ((detail.identity === "archived" || detail.identity === "present")
      && detail.thread?.id === threadId && detail.thread.source === backend) {
      return { ...detail.thread, archiveIdentity: detail.identity };
    }
  }
  throw new Error("The thread's owner did not return its detail.");
}

/** New owner observations supersede both cached facts and reads still in flight. */
export function observeThreadLinkRows(
  api: Api,
  threads: readonly NavigationThreadSummary[],
  windowTarget: FederationRemoteTarget | undefined,
): void {
  const active = caches.get(api);
  const details = detailCaches.get(api);
  if (!active && !details) return;
  const rowCaches = [active, details];
  for (const thread of threads) {
    const target = thread.federation?.ref.target;
    const owner = target?.scope === "remote" ? target : windowTarget;
    const key = rowKey({ backend: thread.source, threadId: thread.id }, owner);
    let entry: Entry | undefined;
    for (const cache of rowCaches) {
      if (!cache) continue;
      const pending = cache.pending.get(key);
      // Only retain facts for identities already encountered as links.
      if (!pending && !cache.settled.has(key)) continue;
      entry ??= { expiresAt: Date.now() + FACTS_TTL_MS, promise: Promise.resolve(observeThreadTitle(thread)) };
      if (pending) pending.latest = entry;
      rememberSettledRow(cache.settled, key, entry);
    }
  }
}

function rememberSettledRow(settled: Map<string, Entry>, key: string, entry: Entry): void {
  settled.set(key, entry);
  if (settled.size > MAX_ROWS) settled.delete(settled.keys().next().value!);
}

function cacheRow(
  cacheByApi: WeakMap<Api, RowCache>,
  api: Api,
  key: string,
  load: () => Promise<ThreadLinkRow | undefined>,
  mode?: "passive" | "demand",
): Promise<ThreadLinkRow | undefined> {
  let cache = cacheByApi.get(api);
  if (!cache) {
    cache = { settled: new Map(), pending: new Map() };
    cacheByApi.set(api, cache);
  }
  const { pending, settled } = cache;
  const currentReads = pending.get(key);
  const cached = currentReads?.latest ?? settled.get(key);
  const pendingPassive = cached?.passive && cached.expiresAt === Infinity;
  if (cached && cached.expiresAt > Date.now() && !(pendingPassive && mode === "demand")) {
    if (settled.delete(key)) settled.set(key, cached);
    return cached.promise;
  }
  // An opened card reuses settled facts and other demand reads. A pending
  // passive read can still be waiting for admission behind unrelated links.
  const entry: Entry = { expiresAt: Infinity, passive: mode === "passive", promise: Promise.resolve(undefined) };
  const reads = currentReads ?? { latest: entry, count: 0 };
  // Keep the latest result available to every outstanding read for this key,
  // even when unrelated results evict it from the settled cache.
  reads.latest = entry;
  reads.count += 1;
  pending.set(key, reads);
  settled.delete(key);
  entry.promise = load().then(async (row) => {
    while (reads.latest !== entry) {
      const latest = reads.latest;
      try {
        return await latest.promise;
      } catch (error) {
        if (reads.latest !== latest) continue;
        if (!row) throw error;
        // A failed demand read can leave a valid passive row as the best facts.
        reads.latest = entry;
      }
    }
    entry.expiresAt = Date.now() + (row ? FACTS_TTL_MS : MISSING_TTL_MS);
    rememberSettledRow(settled, key, entry);
    return row;
  }, (error: unknown) => {
    if (reads.latest !== entry) return reads.latest.promise;
    entry.expiresAt = 0;
    throw error;
  }).finally(() => {
    reads.count -= 1;
    if (reads.count === 0) pending.delete(key);
  });
  return entry.promise;
}

/** Chip hydration and opened cards read the active index. Viewer rows can supply
 * last-known facts when a named owner is unavailable. */
export function readThreadLinkRow(
  api: Api,
  target: Target,
  windowTarget: FederationRemoteTarget | undefined,
  readReason?: "demand",
): Promise<ThreadLinkRow | undefined> {
  const read = api.getNavigationQueryPage;
  if (!read) return Promise.resolve(undefined);
  const owner = target.instanceId ? { scope: "remote" as const, instanceId: target.instanceId } : windowTarget;
  const lookup = { protocol: NAVIGATION_QUERY_PROTOCOL_VERSION, consumer: "exact-link" as const, pageSize: 1,
    ...(readReason ? { readReason } : {}) };
  return cacheRow(caches, api, rowKey(target, owner), async () => {
    try {
      const page = await read({
        ...lookup, inventory: "owner", ...(owner ? { federationTarget: owner } : {}),
        query: { kind: "exact", identities: [{ backend: target.backend, threadId: target.threadId }] },
      });
      const row = page.entries.find(({ row }) => row.id === target.threadId && row.source === target.backend
        && (!row.ref.ownerInstanceId || row.ref.ownerInstanceId === owner?.instanceId))?.row;
      if (!row && (!page.complete || page.coverage.state !== "complete")) {
        throw new Error("The thread's owner has not finished resolving its navigation rows.");
      }
      return row && observeThreadTitle(row);
    } catch (error) {
      if (owner) {
        try {
          const page = await read({
            ...lookup, inventory: "viewer",
            query: { kind: "exact", resolveFromOwners: true,
              identities: [{ backend: target.backend, threadId: target.threadId, ownerInstanceId: owner.instanceId }] },
          });
          const row = page.entries.find(({ row }) => row.id === target.threadId && row.source === target.backend
            && row.ref.ownerInstanceId === owner.instanceId)?.row;
          if (row) return row;
        } catch {
          // Preserve the failed owner read when the local fallback also fails.
        }
      }
      throw error;
    }
  }, readReason ?? "passive");
}

/** Opening a card can resolve an archived identity omitted by the active page. */
export async function readThreadInfoRow(
  api: Api,
  target: Target,
  windowTarget: FederationRemoteTarget | undefined,
): Promise<ThreadLinkRow | undefined> {
  const row = await readThreadLinkRow(api, target, windowTarget, "demand");
  if (row) return row;
  const owner = target.instanceId ? { scope: "remote" as const, instanceId: target.instanceId } : windowTarget;
  return await cacheRow(detailCaches, api, rowKey(target, owner), () => readOwnerDetail(api, target, owner));
}
