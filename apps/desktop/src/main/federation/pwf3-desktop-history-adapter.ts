import { OwnerHistory } from "@pwragent/owner-core/owner-capabilities";
import { createHash } from "node:crypto";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind, AppServerReadThreadResponse, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ReplayCursor, ResourceRef, ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { historySegments, type HistorySegment, type HistorySelection, type HistorySnapshot } from "../app-server/pwf3-history-projection";
import { entrySegments, replayImages } from "./pwf3-history-entry";
import { countHistory, timeHistory } from "./pwf3-telemetry";
import type { desktopHistoryMedia } from "./pwf3-desktop-resource-adapter";
import type { NativeHost } from "./pwf3-native-application";

interface Options {
  history?: OwnerHistory;
  media?: Pick<ReturnType<typeof desktopHistoryMedia>, "capture" | "canRead">;
  registry: Pick<DesktopBackendRegistry, "readThread"> & Partial<Pick<DesktopBackendRegistry, "getActiveTurnForThread">>;
  // The owner journal must advance on every transcript change, including
  // resets. Capture both sides of asynchronous provider pagination.
  cursor(thread: ThreadKey): ReplayCursor;
  // Moves only together with `cursor`.
  earlierRevision?(thread: ThreadKey): ReplayCursor;
  visible(viewer: string, thread: ThreadKey, projectKey?: string): boolean;
  projectThreads?(viewer: string, projectKey: string, signal: AbortSignal): AsyncIterable<ThreadKey>;
  // Allow callers that coordinate their own live feed epoch (such as
  // bindDesktopEngine) to own the single live re-capture loop.
  retryLive?: boolean;
}

function segment(entry: AppServerThreadEntry): HistorySegment {
  const base = { itemId: entry.id, offset: 0, origin: entry.type };
  switch (entry.type) {
    case "message":
      return { ...base, role: entry.role, origin: entry.origin?.kind ?? entry.type, content: entry.text };
    case "activity":
      return { ...base, role: "tool", content: entry.summary };
    case "plan":
      return { ...base, role: "assistant", content: entry.markdown
        ?? [entry.explanation, ...entry.steps.map(step => step.step)].filter(Boolean).join("\n") };
    case "review":
      return { ...base, role: "assistant", content: entry.displayText ?? entry.review };
    case "reasoning":
      return { ...base, role: "assistant", content: entry.summary.join("\n") || entry.preview || "" };
  }
}

function conflict(): never {
  throw Object.assign(new Error("Transcript changed during capture"), { code: E.ERR_CONFLICT });
}

// Registry reads can outlive a cancelled RPC. Drop the observation immediately
// and detach the listener even when a provider rejects after cancellation.
async function pending<T>(read: Promise<T>, signal: AbortSignal) {
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([read, cancelled.promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// A history lookup and its continuations can race other RPCs on a cold
// index. Share the provider walk, but let each caller cancel independently.
function concurrentCaptures() {
  type Result = Promise<HistorySnapshot | undefined>;
  type Build = (signal: AbortSignal, limit?: number) => Result;
  const active = new Map<string, {
    controller: AbortController;
    result: Result;
    readers: number;
    limit?: number;
    pending?: Array<{ signal: AbortSignal; limit: number }>;
  }>();
  return async function share(key: string, signal: AbortSignal, limit: number | undefined, build: Build, live = false): Result {
    // A whole-history capture already in progress satisfies a smaller read.
    const id = !limit || active.has(key) ? key : key + (live ? ":live" : ":" + limit);
    let entry = active.get(id);
    if (entry?.limit && limit && limit > entry.limit && !entry.pending) entry = undefined;
    if (!entry) {
      const controller = new AbortController();
      // A subscription and an open window can request different depths
      // in the same turn of the event loop. Take one cut at the larger
      // requested depth. Each projection still enforces its own limit.
      const pending = live ? new Array<{ signal: AbortSignal; limit: number }>() : undefined;
      const group = { controller, readers: 0, limit, pending };
      const result = pending ? new Promise<void>(resolve => process.nextTick(resolve)).then(() => {
        group.pending = undefined;
        let depth = 0;
        for (const reader of pending) if (!reader.signal.aborted) depth = Math.max(depth, reader.limit);
        if (!depth) return;
        group.limit = depth;
        return build(controller.signal, depth);
      }) : build(controller.signal, limit);
      entry = Object.assign(group, { result });
      active.set(id, entry);
    }
    entry.readers++;
    if (limit) entry.pending?.push({ signal, limit });
    try {
      return await pending(entry.result, signal);
    } catch (error) {
      // A wide read can exceed the budget solely because of older rows
      // the smaller reader never requested. Try its own bound once.
      if (live && limit && entry.limit && limit < entry.limit && !signal.aborted && error instanceof Error
        && "code" in error && (error.code === E.ERR_ITEM_TOO_LARGE || error.code === E.ERR_OVERLOADED_BUSY)) {
        return share(key, signal, limit, build);
      }
      throw error;
    } finally {
      if (--entry.readers === 0) {
        if (active.get(id) === entry) active.delete(id);
        entry.controller.abort();
      }
    }
  };
}

async function* projectMembers(projectKey: string, signal: AbortSignal) {
  const index = await loadLocalNavigationQueryIndex({ callerReason: "pwf3-navigation", reuseSettledLive: true, signal });
  for (const row of index.threads) {
    signal.throwIfAborted();
    if (!row.federation && row.projectKey === projectKey) yield { backend: row.source, threadId: row.id };
  }
}

type Row = { entry: AppServerThreadEntry; id: string };
interface Cached {
  edge: Row[];
  scope: string;
  view: HistorySnapshot;
  adjacent?: string;
  discarded: boolean;
  pendingNotes: AppServerThreadEntry[];
  bytes: number;
  expires: number;
}

const budget = 32 * 1024 * 1024;
function tooLarge(stage: "raw" | "index"): never {
  countHistory(`tooLarge.${stage}`);
  throw Object.assign(new Error("History window exceeds capture budget"), { code: E.ERR_ITEM_TOO_LARGE });
}

// Charge the working set before retaining a provider row, including nested
// activity payloads. This is a logical budget, not a V8 heap measurement.
function charge(value: unknown, available: number): number {
  available -= typeof value === "string" ? 32 + 2 * value.length : 32;
  if (available >= 0 && value && typeof value === "object") {
    for (const key in value) {
      if (Object.hasOwn(value, key)) available = charge(Reflect.get(value, key), available);
      if (available < 0) break;
    }
  }
  return available;
}

export function createDesktopHistoryAdapter(options: Options): NonNullable<NativeHost["historySearch"]> {
  // Bound retained indexes across all viewer sessions. A project scan must
  // not evict active thread history or share a project-only authorization.
  const provider = options.history ?? new OwnerHistory(options.registry);
  const share = concurrentCaptures();
  const cache = new Map<string, Cached>();
  let retained = 0;
  let inFlight = 0;
  function remove(key: string) {
    retained -= cache.get(key)?.bytes ?? 0;
    cache.delete(key);
  }
  return viewer => {
    if (!viewer) return;
    async function observe(thread: ThreadKey, signal: AbortSignal, history: boolean, projectKey?: string, limit?: number, selection?: HistorySelection) {
      const { backend, threadId } = thread;
      const visible = () => options.visible(viewer, thread, projectKey);
      const anchor = selection?.beforeTurnId;
      const maxLiveRetries = options.retryLive === false ? 0 : 1;
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        if (!isAppServerBackendKind(backend) || !visible()) return;
        const snapshot = { ...options.cursor(thread) };
        const media = history && options.media?.canRead(viewer, thread) ? options.media : undefined;
        const scope = JSON.stringify([viewer, backend, threadId, !!media, !!selection?.desktop]);
        const key = projectKey === undefined ? JSON.stringify([scope, anchor]) : undefined;
        // Never seed a new live feed from a stale provider page. Interior
        // fills and prior pages can reuse the captured generation.
        const live = Boolean(key && !anchor && !selection?.gap && options.registry.getActiveTurnForThread?.({ backend, threadId }));
        let suffix: Cached | undefined;
        let end = 0;
        if (key && !live) {
          for (const [id, cached] of cache) {
            if (cached.scope !== scope) continue;
            const previous = cached.view.snapshot;
            const cut = selection?.retained;
            const same = previous.epoch === snapshot.epoch && previous.seq === snapshot.seq;
            if (cached.expires <= Date.now() || (!same && (!cut || cut.snapshotId !== cached.view.snapshotId
              || cut.snapshot.epoch !== previous.epoch || cut.snapshot.seq !== previous.seq))) {
              remove(id);
              continue;
            }
            if (!anchor && id !== key) continue;
            const index = anchor ? cached.view.indexOf(anchor) : cached.view.length;
            if (index < 0) continue;
            if ((!cached.view.previousCursor && !cached.view.hasEarlier) || (limit && index >= limit)) {
              cache.delete(id);
              cache.set(id, cached);
              if (history) countHistory("capture.cached");
              return cached.view;
            }
            // Never splice old and new provider positions, or walk past
            // a discarded lookbehind row when extending a suffix.
            if (!same || cached.discarded) continue;
            if (!suffix || index > end) {
              suffix = cached;
              end = index;
            }
          }
        }
        const current = () => {
          const latest = options.cursor(thread);
          return latest.epoch === snapshot.epoch && (latest.seq === snapshot.seq
            || (live && history && limit !== undefined && selection?.completing?.()));
        };
        const build = async (signal: AbortSignal, depth = limit) => {
          signal.throwIfAborted();
          if (!visible() || (media && !media.canRead(viewer, thread))) return;
          if (!current()) conflict();
          if (live && history) countHistory("capture.live");
          let reserved = 0;
          const reserve = (row: AppServerThreadEntry) => {
            const total = budget - charge(row, budget - reserved);
            if (total > budget) tooLarge("raw");
            if (inFlight + total - reserved > budget) {
              countHistory("capture.busy");
              throw Object.assign(new Error("Concurrent history captures exceed budget"), { code: E.ERR_OVERLOADED_BUSY });
            }
            inFlight += total - reserved;
            reserved = total;
          };
          try {
            const capture = () => read({ backend, threadId }, snapshot, signal, visible, media,
              scope, key, depth, selection, suffix, end, reserve, current);
            return await (history && depth ? timeHistory("capture", capture) : capture());
          } finally {
            inFlight -= reserved;
          }
        };
        try {
          if (!key) return await build(signal);
          const group = JSON.stringify([key, String(snapshot.epoch), String(snapshot.seq), !!selection?.completing]);
          const result = await share(group, signal, limit, build, live && history && !!limit && !!selection?.desktop);
          signal.throwIfAborted();
          if (!visible() || (media && !media.canRead(viewer, thread))) return;
          if (!current()) conflict();
          return result;
        } catch (error) {
          const isConflict = error instanceof Error && "code" in error && error.code === E.ERR_CONFLICT;
          const latest = options.cursor(thread);
          // Re-capture on the owner when a live streaming turn advances its
          // sequence mid-read, so viewers get a consistent snapshot and cursor
          // instead of a spurious ERR_CONFLICT.
          if (live && attempt < maxLiveRetries && isConflict && !signal.aborted
            && snapshot.epoch === latest.epoch && snapshot.seq !== latest.seq) {
            continue;
          }
          throw error;
        }
      }
    }

    async function read(thread: { backend: AppServerBackendKind; threadId: string }, snapshot: ReplayCursor,
      signal: AbortSignal, visible: () => boolean, media: Options["media"], scope: string,
      key: string | undefined, limit: number | undefined, selection: HistorySelection | undefined,
      suffix: Cached | undefined, end: number, reserve: (row: AppServerThreadEntry) => void, current: () => boolean | undefined) {
      const { backend, threadId } = thread;
      const anchor = selection?.beforeTurnId;
      let expires = Math.min(Date.now() + 300000, suffix?.expires ?? Infinity);
      const seen = new Set<string>();
      const rows: Row[] = [];
      // A provider page can overshoot a turn boundary. Carry a small raw
      // remainder for sequential paging, never encode it or resolve its
      // images. A larger edge is re-read by anchor only if requested.
      const edge: Row[] = [];
      const edgeLimit = 256 * 1024;
      let spare = edgeLimit;
      let discarded = false;
      function carry(entry: AppServerThreadEntry) {
        if (discarded) return;
        const remaining = charge(entry, spare);
        // A large lookbehind disables reuse, but did not reject this read.
        if (remaining < 0) {
          discarded = true;
          edge.length = 0;
        } else spare = remaining;
      }
      // A turnless overlay between two items of one turn belongs at that
      // position, without manufacturing a parent on the normalized entry.
      let adjacent = suffix?.adjacent;
      let pendingNotes = suffix?.pendingNotes.slice() ?? [];
      let chargedNotes = 0;
      const ids = new Set<string>();
      function keep(entry: AppServerThreadEntry, id: string, charged = false) {
        if (id === anchor) return;
        if (limit && (edge.length || discarded || (ids.size + end >= limit && !ids.has(id)))) {
          carry(entry);
          if (!discarded) edge.push({ entry, id });
          return;
        }
        if (limit && !charged) reserve(entry);
        rows.push({ entry, id });
        if (!suffix || suffix.view.indexOf(id) < 0) ids.add(id);
      }
      function notes(older?: string) {
        let i = 0;
        for (const note of pendingNotes) keep(note, older && adjacent === older ? older : note.id, i++ < chargedNotes);
        chargedNotes = 0;
        pendingNotes = [];
      }
      let before = suffix?.view.previousCursor;
      let found = !anchor || !!suffix;
      if (suffix) for (const row of suffix.edge) keep(row.entry, row.id);
      let pageLimit = limit && Math.min(200, limit + 1 - end - ids.size);
      // A provider cursor is opaque. On a cold anchor miss discard newer
      // entries as we seek. For sequential reads resume at the cached edge
      // and carry only the part older than the requested anchor.
      while (!edge.length && !discarded && (!suffix || before)) {
        let page: AppServerReadThreadResponse;
        if (limit) countHistory("provider.calls");
        try {
          const snapshotPage = () => provider.snapshot({
            backend, threadId, before, ...(pageLimit && { limit: pageLimit }),
          });
          page = await pending(limit ? timeHistory("snapshot", snapshotPage) : snapshotPage(), signal);
        } catch (error) {
          if (limit && !signal.aborted && error instanceof Error && "code" in error
            && error.code === E.ERR_ITEM_TOO_LARGE) countHistory("tooLarge.provider");
          throw error;
        }
        signal.throwIfAborted();
        if (!visible() || page.backend !== backend || page.threadId !== threadId) return;
        if (!current()) conflict();
        const { entries, messages, pagination } = page.replay;
        if (limit) countHistory("provider.rows", entries.length || messages.length);
        for (let i = (entries.length || messages.length) - 1; i >= 0; i--) {
          const row: AppServerThreadEntry = entries.length ? entries[i]! : { ...messages[i]!, type: "message" };
          const id = row.turn?.id ?? row.id;
          if (id === anchor) found = true;
          if (!found) continue;
          if (!row.turn && adjacent) {
            pendingNotes.push(row);
          } else {
            if (pendingNotes.length) notes(row.turn?.id);
            adjacent = row.turn?.id;
            keep(row, id);
          }
        }
        if (!pagination.hasPreviousPage) { before = undefined; break; }
        before = pagination.previousCursor;
        if (!before || seen.has(before)) conflict();
        seen.add(before);
        if (limit && pageLimit) {
          if (edge.length || discarded) break;
          while (chargedNotes < pendingNotes.length) reserve(pendingNotes[chargedNotes++]!);
          if (seen.size >= limit + 512) conflict();
          pageLimit = Math.min(200, pageLimit * 2);
        }
      }

      // Once there is a lookbehind turn, notes on its older side cannot
      // affect the requested window. Resolve them on continuation, when
      // their other neighbor is known. Charge them even while unindexed.
      if (!before) notes();
      else for (const note of pendingNotes) carry(note);
      const resolve = media?.capture(viewer, thread);
      const images = new Map<string, Map<string, ResourceRef | undefined>>();
      const grouped = new Map<string, HistorySegment[]>();
      while (rows.length) {
        const { entry, id } = rows.pop()!;
        let items = grouped.get(id);
        if (!items) grouped.set(id, items = []);
        const primary = selection?.desktop && entry.type !== "message" ? undefined : segment(entry);
        if (selection?.desktop) items.push(...entrySegments(entry));
        if (primary) items.push(primary);
        if (!selection?.desktop && entry.type === "activity") {
          for (const detail of entry.details) {
            items.push({ role: "tool", origin: detail.kind, itemId: detail.id,
              offset: 0, content: detail.markdown ?? detail.label });
          }
        }
        if (media && resolve && entry.turn) {
          const offset = typeof primary?.content === "string" ? Buffer.byteLength(primary.content) : 0;
          for (const [index, image] of replayImages(entry).entries()) {
            signal.throwIfAborted();
            if (!visible() || !media.canRead(viewer, thread)) return;
            // Messaging de-duplicates screenshots by URL within a turn.
            // Reuse the first selector so assistantReply sees one identity
            // even when the same image appears in several tool details.
            let refs = images.get(id);
            if (!refs) images.set(id, refs = new Map());
            if (!refs.has(image.url)) {
              try {
                refs.set(image.url, await pending(resolve(id, entry.id, index, image.url), signal));
              } catch (error) {
                if (!signal.aborted && error instanceof Error && "code" in error
                  && error.code === E.ERR_ITEM_TOO_LARGE) countHistory("tooLarge.media");
                throw error;
              }
            }
            const ref = refs.get(image.url);
            if (!ref) continue;
            expires = Math.min(expires, Number(ref.lifetime));
            items.push({ ...(primary ?? segment(entry)), offset: offset + index + 1, content: ref });
          }
        }
      }
      signal.throwIfAborted();
      if (!visible() || (media && !media.canRead(viewer, thread))) return;
      if (!current()) conflict();
      const positions = new Map<string, number>();
      const digest = createHash("sha256");
      let bytes = 0;
      function indexTurn(turnId: string, items: readonly HistorySegment[]) {
        const segments = historySegments(items);
        const hash = createHash("sha256").update(JSON.stringify(turnId));
        let size = 128 + 2 * turnId.length;
        for (const { itemId, offset, role, origin, content, entry } of segments) {
          const meta = JSON.stringify([itemId, offset, role, origin, typeof content === "string" ? Buffer.byteLength(content) : {
            ...content, lifetime: undefined, length: String(content.length),
          }, entry?.length]);
          hash.update(meta);
          size += 128 + 2 * meta.length;
          if (typeof content === "string") {
            hash.update(content);
            size += 2 * content.length;
          }
          if (entry) {
            hash.update(entry);
            size += entry.length;
          }
        }
        return { turnId, items: segments, revision: hash.digest("hex"), size };
      }
      const turns: ReturnType<typeof indexTurn>[] = [];
      for (const [turnId, items] of grouped) {
        positions.set(turnId, turns.length);
        const turn = indexTurn(turnId, items);
        bytes += turn.size;
        if (limit && bytes > budget) tooLarge("index");
        turns.push(turn);
      }
      if (suffix) {
        for (let i = 0; i < end; i++) {
          const turn = suffix.view.at(i);
          const position = positions.get(turn.turnId);
          if (position !== undefined) {
            const older = turns[position]!;
            turns[position] = indexTurn(older.turnId, [...older.items, ...turn.items]);
          } else {
            positions.set(turn.turnId, turns.length);
            turns.push({ ...turn, size: turn.size!, revision: turn.revision! });
          }
        }
      }
      // An anchor is a boundary only. Do not retain or reproject its payload.
      if (anchor && found) {
        positions.set(anchor, turns.length);
        turns.push(indexTurn(anchor, []));
      }
      bytes = 0;
      for (const turn of turns) {
        bytes += turn.size;
        digest.update(turn.revision);
      }
      if (limit && bytes > budget) tooLarge("index");
      bytes += edgeLimit - spare;
      const snapshotId = digest.digest("hex");
      const view: HistorySnapshot = {
        snapshot, earlierRevision: options.earlierRevision?.(thread), snapshotId, length: turns.length, previousCursor: before, hasEarlier: discarded || edge.length > 0,
        indexOf: (turnId: string) => positions.get(turnId) ?? -1,
        at: (index: number) => turns[index]!,
      };
      if (key && bytes <= budget) {
        remove(key);
        while (retained + bytes > budget || cache.size >= 16) remove(cache.keys().next().value!);
        cache.set(key, { scope, view, adjacent, pendingNotes: discarded ? [] : pendingNotes, edge, bytes, expires, discarded });
        retained += bytes;
      }
      return view;
    }

    return {
      capture: (thread, signal, limit, selection) => observe(thread, signal, true, undefined, limit, selection),
      async *index({ scope, query, limit }, signal) {
        signal.throwIfAborted();
        const project = scope.kind === "project" ? scope.projectKey : undefined;
        const candidates = scope.kind === "thread" ? [scope.thread]
          : options.projectThreads?.(viewer, scope.projectKey, signal) ?? projectMembers(scope.projectKey, signal);
        const needle = query.toLowerCase();
        for await (const thread of candidates) {
          if (scope.kind === "project" && scope.backend && thread.backend !== scope.backend) continue;
          const view = await observe(thread, signal, false, project);
          if (!view) continue;
          for (let i = view.length - 1; i >= 0; i--) {
            const { turnId, items } = view.at(i);
            // Search a complete item, including matches spanning UTF-8
            // segment boundaries. Return only one excerpt per item.
            const text = new Map<string, string>();
            for (const { itemId, content } of items) {
              if (typeof content === "string") text.set(itemId, (text.get(itemId) ?? "") + content);
            }
            for (const [itemId, content] of text) {
              const start = content.toLowerCase().indexOf(needle);
              if (start < 0) continue;
              signal.throwIfAborted();
              if (!options.visible(viewer, thread, project)) break;
              const excerpt = Buffer.from(content.slice(Math.max(0, start - 128), start + 768)).toString("utf8");
              yield { thread: { ...thread }, turnId, itemId, excerpt };
              signal.throwIfAborted();
              if (--limit === 0) return;
            }
          }
        }
      },
    };
  };
}
