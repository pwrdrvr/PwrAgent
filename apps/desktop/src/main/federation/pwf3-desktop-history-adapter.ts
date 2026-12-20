import { createHash } from "node:crypto";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { AppServerBackendKind, AppServerReadThreadResponse, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ReplayCursor, ResourceRef, ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { historySegments, type HistorySegment, type HistorySnapshot } from "../app-server/pwf3-history-projection";
import { replayImages, type desktopHistoryMedia } from "./pwf3-desktop-resource-adapter";
import type { NativeHost } from "./pwf3-native-application";

interface Options {
  media?: ReturnType<typeof desktopHistoryMedia>;
  registry: Pick<DesktopBackendRegistry, "readThread"> & Partial<Pick<DesktopBackendRegistry, "getActiveTurnForThread">>;
  // The owner journal must advance on every transcript change, including
  // resets. Capture both sides of asynchronous provider pagination.
  cursor(thread: ThreadKey): ReplayCursor;
  visible(viewer: string, thread: ThreadKey, projectKey?: string): boolean;
  projectThreads?(viewer: string, projectKey: string, signal: AbortSignal): AsyncIterable<ThreadKey>;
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
  const active = new Map<string, {
    controller: AbortController;
    result: Promise<HistorySnapshot | undefined>;
    readers: number;
  }>();
  return async (key: string, signal: AbortSignal, limit: number | undefined, build: (signal: AbortSignal) => Promise<HistorySnapshot | undefined>) => {
    // A whole-history capture already in progress satisfies a smaller read.
    if (limit && !active.has(key)) key += ":" + limit;
    let entry = active.get(key);
    if (!entry) {
      const controller = new AbortController();
      entry = { controller, result: build(controller.signal), readers: 0 };
      active.set(key, entry);
    }
    entry.readers++;
    try {
      return await pending(entry.result, signal);
    } finally {
      if (--entry.readers === 0) {
        active.delete(key);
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

export function createDesktopHistoryAdapter(options: Options): NonNullable<NativeHost["historySearch"]> {
  // Bound retained indexes across all viewer sessions. A project scan must
  // not evict active thread history or share a project-only authorization.
  const share = concurrentCaptures();
  const cache = new Map<string, { view: HistorySnapshot; bytes: number; expires: number }>();
  const budget = 32 * 1024 * 1024;
  let retained = 0;
  function remove(key: string) {
    retained -= cache.get(key)?.bytes ?? 0;
    cache.delete(key);
  }
  return viewer => {
    if (!viewer) return;
    async function observe(thread: ThreadKey, signal: AbortSignal, history: boolean, projectKey?: string, limit?: number) {
      signal.throwIfAborted();
      const { backend, threadId } = thread;
      const visible = () => options.visible(viewer, thread, projectKey);
      if (!isAppServerBackendKind(backend) || !visible()) return;
      const snapshot = { ...options.cursor(thread) };
      const media = history && options.media?.canRead(viewer, thread) ? options.media : undefined;
      const key = projectKey === undefined ? JSON.stringify([viewer, backend, threadId, !!media]) : undefined;
      // Assistant batches advance the replay log, independently of the
      // cold-history index. A new live feed must never seed from its cache.
      const live = key && options.registry.getActiveTurnForThread?.({ backend, threadId });
      const cached = !live && key && cache.get(key);
      let suffix: { view: HistorySnapshot; bytes: number; expires: number } | undefined;
      if (cached) {
        remove(key);
        const previous = cached.view.snapshot;
        if (previous.epoch === snapshot.epoch && previous.seq === snapshot.seq && cached.expires > Date.now()) {
          cache.set(key, cached);
          retained += cached.bytes;
          // The oldest retained turn can still straddle a provider page.
          if (!cached.view.previousCursor || (limit && cached.view.length > limit)) return cached.view;
          suffix = cached;
        }
      }
      const build = (signal: AbortSignal) => read({ backend, threadId }, snapshot, signal, visible, media, key, limit, suffix || undefined);
      if (!key) return build(signal);
      const result = await share(JSON.stringify([key, String(snapshot.epoch), String(snapshot.seq)]), signal, limit, build);
      signal.throwIfAborted();
      if (!visible() || (media && !media.canRead(viewer, thread))) return;
      const latest = options.cursor(thread);
      if (snapshot.epoch !== latest.epoch || snapshot.seq !== latest.seq) conflict();
      return result;
    }

    async function read(thread: { backend: AppServerBackendKind; threadId: string }, snapshot: ReplayCursor,
      signal: AbortSignal, visible: () => boolean, media: Options["media"], key?: string, limit?: number,
      suffix?: { view: HistorySnapshot; bytes: number; expires: number }) {
      const { backend, threadId } = thread;
      let expires = Date.now() + 300000;
      const pages: AppServerThreadEntry[][] = [];
      const seen = new Set<string>();
      // Read only through the requested latest window. Keep the opaque
      // provider continuation separate from the viewer turn anchor.
      const ids = new Set<string>();
      // Entry-paged providers need a lookbehind to prove the oldest requested
      // turn is complete. A cached suffix may itself start mid-turn.
      let pageLimit = limit && Math.min(200, limit + 1);
      let before = suffix?.view.previousCursor;
      if (suffix) expires = Math.min(expires, suffix.expires);
      do {
        const page: AppServerReadThreadResponse = await pending(options.registry.readThread({
          backend, threadId, before, ...(pageLimit && { limit: pageLimit }), includeTurns: true, includeAccounting: false,
          viewOnly: true, preserveAutomaticArchive: true, countsAsActivity: false,
        }), signal);
        signal.throwIfAborted();
        if (!visible() || page.backend !== backend || page.threadId !== threadId) return;
        const current = options.cursor(thread);
        if (current.epoch !== snapshot.epoch || current.seq !== snapshot.seq) conflict();
        const { entries, messages, pagination } = page.replay;
        pages.push(entries.length ? entries : messages.map(message => ({ ...message, type: "message" })));
        if (!pagination.hasPreviousPage) { before = undefined; break; }
        before = pagination.previousCursor;
        if (!before || seen.has(before)) conflict();
        seen.add(before);
        if (limit && pageLimit) {
          const pageEntries = pages.at(-1)!;
          let complete = false;
          for (let i = pageEntries.length - 1; i >= 0; i--) {
            const item = pageEntries[i]!;
            const id = item.turn?.id ?? item.id;
            if (ids.has(id) || (suffix && suffix.view.indexOf(id) >= 0)) continue;
            if (ids.size + (suffix?.view.length ?? 0) >= limit) {
              complete = true;
              break;
            }
            ids.add(id);
          }
          if (complete) break;
          // A long turn may span many entry pages. Refuse a runaway walk
          // instead of returning a partial turn with an unusable anchor.
          if (pages.length >= limit + 512) conflict();
          // Grow the entry budget when a provider paginates within a turn.
          // Do not reread one tiny page per fragment of a long response.
          pageLimit = Math.min(200, pageLimit * 2);
        }
      } while (before);

      const resolve = media?.capture(viewer, thread);
      const images = new Map<string, Map<string, ResourceRef | undefined>>();
      const grouped = new Map<string, HistorySegment[]>();
      for (const page of pages.reverse()) {
        for (const entry of page) {
          const id = entry.turn?.id ?? entry.id;
          let items = grouped.get(id);
          if (!items) grouped.set(id, items = []);
          const primary = segment(entry);
          items.push(primary);
          if (entry.type === "activity") {
            for (const detail of entry.details) {
              items.push({ role: "tool", origin: detail.kind, itemId: detail.id,
                offset: 0, content: detail.markdown ?? detail.label });
            }
          }
          if (media && resolve && entry.turn) {
            const offset = typeof primary.content === "string" ? Buffer.byteLength(primary.content) : 0;
            for (const [index, image] of replayImages(entry).entries()) {
              signal.throwIfAborted();
              if (!visible() || !media.canRead(viewer, thread)) return;
              // Messaging de-duplicates screenshots by URL within a turn.
              // Reuse the first selector so assistantReply sees one identity
              // even when the same image appears in several tool details.
              let refs = images.get(id);
              if (!refs) images.set(id, refs = new Map());
              if (!refs.has(image.url)) {
                refs.set(image.url, await pending(resolve(id, entry.id, index, image.url), signal));
              }
              const ref = refs.get(image.url);
              if (!ref) continue;
              expires = Math.min(expires, Number(ref.lifetime));
              items.push({ ...primary, offset: offset + index + 1, content: ref });
            }
          }
        }
      }
      signal.throwIfAborted();
      if (!visible() || (media && !media.canRead(viewer, thread))) return;
      const current = options.cursor(thread);
      if (current.epoch !== snapshot.epoch || current.seq !== snapshot.seq) conflict();
      const positions = new Map<string, number>();
      const digest = createHash("sha256");
      let bytes = 0;
      function indexTurn(turnId: string, items: readonly HistorySegment[]) {
        const segments = historySegments(items);
        const encoded = JSON.stringify({ turnId, items: segments }, (key, value) =>
          key === "lifetime" ? undefined : typeof value === "bigint" ? String(value) : value);
        const revision = createHash("sha256").update(encoded).digest("hex");
        digest.update(revision);
        bytes += 128 + 2 * encoded.length;
        return { turnId, items: segments, revision };
      }
      const turns: ReturnType<HistorySnapshot["at"]>[] = Array.from(grouped, ([turnId, items], index) => {
        positions.set(turnId, index);
        return indexTurn(turnId, items);
      });
      if (suffix) {
        bytes += suffix.bytes;
        digest.update(suffix.view.snapshotId);
        for (let i = 0; i < suffix.view.length; i++) {
          const turn = suffix.view.at(i);
          const position = positions.get(turn.turnId);
          if (position !== undefined) {
            const older = turns[position]!;
            turns[position] = indexTurn(older.turnId, [...older.items, ...turn.items]);
          } else {
            positions.set(turn.turnId, turns.length);
            turns.push(turn);
          }
        }
      }
      const snapshotId = digest.digest("hex");
      const view: HistorySnapshot = {
        snapshot, snapshotId, length: turns.length, previousCursor: before,
        indexOf: (turnId: string) => positions.get(turnId) ?? -1,
        at: (index: number) => turns[index]!,
      };
      if (key && bytes <= budget) {
        remove(key);
        while (retained + bytes > budget || cache.size >= 16) remove(cache.keys().next().value!);
        cache.set(key, { view, bytes, expires });
        retained += bytes;
      }
      return view;
    }

    return {
      capture: (thread, signal, limit) => observe(thread, signal, true, undefined, limit),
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
