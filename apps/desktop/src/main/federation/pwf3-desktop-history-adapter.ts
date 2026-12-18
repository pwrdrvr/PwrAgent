import { createHash } from "node:crypto";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { AppServerReadThreadResponse, AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import type { ReplayCursor, ThreadKey } from "@pwragent/shared/contracts/pwf3-registry";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { loadLocalNavigationQueryIndex } from "../app-server/navigation-query-source";
import { historySegments, type HistorySegment } from "../app-server/pwf3-history-projection";
import type { NativeHost } from "./pwf3-native-application";

interface Options {
  registry: Pick<DesktopBackendRegistry, "readThread">;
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

async function* projectMembers(projectKey: string, signal: AbortSignal) {
  const index = await loadLocalNavigationQueryIndex({ callerReason: "pwf3-navigation", reuseSettledLive: true, signal });
  for (const row of index.threads) {
    signal.throwIfAborted();
    if (!row.federation && row.projectKey === projectKey) yield { backend: row.source, threadId: row.id };
  }
}

export function createDesktopHistoryAdapter(options: Options): NonNullable<NativeHost["historySearch"]> {
  return viewer => {
    if (!viewer) return;
    async function observe(thread: ThreadKey, signal: AbortSignal, projectKey?: string) {
      signal.throwIfAborted();
      const { backend, threadId } = thread;
      const visible = () => options.visible(viewer, thread, projectKey);
      if (!isAppServerBackendKind(backend) || !visible()) return;
      const snapshot = { ...options.cursor(thread) };
      const pages: AppServerThreadEntry[][] = [];
      const seen = new Set<string>();
      let before: string | undefined;
      do {
        const page: AppServerReadThreadResponse = await pending(options.registry.readThread({
          backend, threadId, before, includeTurns: true, includeAccounting: false,
          viewOnly: true, preserveAutomaticArchive: true, countsAsActivity: false,
        }), signal);
        signal.throwIfAborted();
        if (!visible() || page.backend !== backend || page.threadId !== threadId) return;
        const current = options.cursor(thread);
        if (current.epoch !== snapshot.epoch || current.seq !== snapshot.seq) conflict();
        const { entries, messages, pagination } = page.replay;
        pages.push(entries.length ? entries : messages.map(message => ({ ...message, type: "message" })));
        if (!pagination.hasPreviousPage) break;
        before = pagination.previousCursor;
        if (!before || seen.has(before)) conflict();
        seen.add(before);
      } while (before);

      const grouped = new Map<string, HistorySegment[]>();
      for (const page of pages.reverse()) {
        for (const entry of page) {
          const id = entry.turn?.id ?? entry.id;
          let items = grouped.get(id);
          if (!items) grouped.set(id, items = []);
          items.push(segment(entry));
          if (entry.type === "activity") {
            for (const detail of entry.details) {
              items.push({ role: "tool", origin: detail.kind, itemId: detail.id,
                offset: 0, content: detail.markdown ?? detail.label });
            }
          }
        }
      }
      const positions = new Map<string, number>();
      const digest = createHash("sha256");
      const turns = Array.from(grouped, ([turnId, items], index) => {
        positions.set(turnId, index);
        const turn = { turnId, items: historySegments(items) };
        digest.update(JSON.stringify(turn));
        return turn;
      });
      const snapshotId = digest.digest("hex");
      return {
        snapshot, snapshotId, length: turns.length,
        indexOf: (turnId: string) => positions.get(turnId) ?? -1,
        at: (index: number) => turns[index]!,
      };
    }

    return {
      capture: (thread, signal) => observe(thread, signal),
      async *index({ scope, query, limit }, signal) {
        signal.throwIfAborted();
        const project = scope.kind === "project" ? scope.projectKey : undefined;
        const candidates = scope.kind === "thread" ? [scope.thread]
          : options.projectThreads?.(viewer, scope.projectKey, signal) ?? projectMembers(scope.projectKey, signal);
        const needle = query.toLowerCase();
        for await (const thread of candidates) {
          const view = await observe(thread, signal, project);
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
