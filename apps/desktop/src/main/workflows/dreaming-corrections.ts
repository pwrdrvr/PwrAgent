import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import { clusterCorrections, correctionSignals } from "@pwragent/owner-core/dreaming-corrections";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { ThreadReviewItem } from "@pwragent/shared/contracts/thread-reviews";
import type { DreamingActor, DreamingCandidate } from "@pwragent/shared/automation-savings";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { automationSavingsStorage } from "../storage/desktop-automation-savings";

type Ledger = ReturnType<typeof automationSavingsStorage>;

export async function scanCorrections(host: DesktopBackendRegistry, ledger: Ledger, now: number, signal: AbortSignal, projectKey?: string) {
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

  // Freeze the sample before starting provider reads. An isolated project
  // cannot meet the two-thread threshold, even with many turns in one thread.
  const rows: ReturnType<typeof correctionSignals> = [];
  const projects = new Map<string, number>();
  const sample = [];
  let remaining = 24;
  for (const { backend, threadId, items, usage } of sources.values()) {
    signal.throwIfAborted();
    if (!items.length && remaining <= 0) continue;
    const summary = host.getCachedThreadSummary({ backend, threadId });
    if (!summary || summary.linkedDirectories.length > 1) continue;
    if (projectKey && (!summary.linkedDirectories[0] || classifyDirectory(summary.linkedDirectories[0]).key !== projectKey)) continue;
    const root = summary.linkedDirectories[0]?.path;
    if (!root && !summary.projectKey) continue;
    const project = root ? "repo:" + root : "project:" + summary.projectKey;
    const source = { backend, threadId, project, repo: !!root };
    const evidence = items.length ? correctionSignals(source, [], items, now) : [];
    const replay = usage && remaining > 0;
    if (!replay && !evidence.length) continue;
    projects.set(project, (projects.get(project) ?? 0) + 1);
    rows.push(...evidence);
    if (replay) {
      remaining--;
      sample.push(source);
    }
  }

  const queue = sample.filter(source => projects.get(source.project)! >= 2).values();
  async function worker() {
    for (const source of queue) {
      signal.throwIfAborted();
      const { backend, threadId } = source;
      const entries = await host.readDreamingEntries({ backend, threadId }).catch(() => undefined);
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
  signal: AbortSignal, spend: DreamingCandidate[], projectKey?: string) {
  const corrections = await scanCorrections(host, ledger, now, signal, projectKey);
  return [...corrections, ...spend].slice(0, 8);
}
