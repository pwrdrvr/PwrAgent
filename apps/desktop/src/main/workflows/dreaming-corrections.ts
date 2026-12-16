import { clusterCorrections, correctionSignals } from "@pwragent/owner-core/dreaming-corrections";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { ThreadReviewItem } from "@pwragent/shared/contracts/thread-reviews";
import type { DreamingActor, DreamingCandidate } from "@pwragent/shared/automation-savings";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { automationSavingsStorage } from "../storage/desktop-automation-savings";

type Ledger = ReturnType<typeof automationSavingsStorage>;

export async function scanCorrections(host: DesktopBackendRegistry, ledger: Ledger, now: number, signal: AbortSignal) {
  const { threads, reviews } = ledger.correctionSources(now);
  const sources = new Map<string, DreamingActor & { usage: boolean; items: ThreadReviewItem[] }>();
  function include(backend: string, threadId: string) {
    if (typeof backend !== "string" || !isAppServerBackendKind(backend) || typeof threadId !== "string" || !threadId) return;
    const key = JSON.stringify([backend, threadId]);
    const current = sources.get(key);
    if (current) return current;
    const source = { backend, threadId, usage: false, items: [] as ThreadReviewItem[] };
    sources.set(key, source);
    return source;
  }
  for (const thread of threads) {
    const source = include(thread.backend, thread.threadId);
    if (source) source.usage = true;
  }
  for (const review of reviews) {
    const source = include(review.backend, review.threadId);
    if (source) source.items.push(...review.items.slice(0, 32));
  }

  // One recent page per local thread, no archive, accounting, listing, or
  // selected-thread enrichment. Review-only sources need no transcript read.
  const rows: ReturnType<typeof correctionSignals> = [];
  const queue = sources.values();
  let remaining = 24;
  async function worker() {
    for (const { backend, threadId, items, usage } of queue) {
      signal.throwIfAborted();
      if (!items.length && remaining <= 0) continue;
      const actor = { backend, threadId };
      const summary = host.getCachedThreadSummary(actor);
      if (!summary || summary.linkedDirectories.length > 1) continue;
      const root = summary.linkedDirectories[0]?.path;
      if (!root && !summary.projectKey) continue;
      const project = root ? "repo:" + root : "project:" + summary.projectKey;
      const source = { ...actor, project, repo: !!root };
      if (items.length) rows.push(...correctionSignals(source, [], items, now));
      if (!usage || remaining <= 0) continue;
      remaining--;
      const entries = await host.readDreamingEntries(actor).catch(() => undefined);
      if (entries) rows.push(...correctionSignals(source, entries, [], now));
    }
  }
  await Promise.all([worker(), worker()]);
  signal.throwIfAborted();
  return clusterCorrections(rows, now, keys =>
    new Set(ledger.correctionOutcomes(keys).map(row => row.key))).slice(0, 8);
}

// Preview and execution share ranking, suppression and the eight-slot reserve.
export async function dreamingBatch(host: DesktopBackendRegistry, ledger: Ledger, now: number,
  signal: AbortSignal, spend: DreamingCandidate[]) {
  const corrections = await scanCorrections(host, ledger, now, signal);
  return [...corrections, ...spend].slice(0, 8);
}
