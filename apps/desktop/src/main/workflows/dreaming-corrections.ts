import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import { correctionReport, correctionSignals } from "@pwragent/owner-core/dreaming-corrections";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import type { ThreadReviewItem } from "@pwragent/shared/contracts/thread-reviews";
import type { DreamingActor, DreamingCandidate } from "@pwragent/shared/automation-savings";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { automationSavingsStorage } from "../storage/desktop-automation-savings";

type Ledger = ReturnType<typeof automationSavingsStorage>;

async function scan(host: DesktopBackendRegistry, ledger: Ledger, now: number, signal: AbortSignal,
  projectKey?: string, registered?: ReadonlySet<string>) {
  const { threads, reviews, truncated } = ledger.correctionSources(now);
  let incomplete = !!truncated;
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
    if (review.items.length > 32) incomplete = true;
    if (source) source.items.push(...review.items.slice(0, 32));
  }

  // Count eligible sources before applying the replay limit. Only an
  // explicit profile inventory may corroborate rules across repositories.
  const rows: ReturnType<typeof correctionSignals> = [];
  const projects = new Map<string, number>();
  const sample = [];
  const shared = new Set<string>();
  for (const { backend, threadId, items, usage } of sources.values()) {
    signal.throwIfAborted();
    const summary = host.getCachedThreadSummary({ backend, threadId });
    if (!summary || summary.linkedDirectories.length > 1) {
      incomplete = true;
      continue;
    }
    const linked = summary.linkedDirectories[0];
    const key = linked && classifyDirectory(linked).key;
    if (projectKey && key !== projectKey) continue;
    const root = summary.linkedDirectories[0]?.path;
    if (!root && !summary.projectKey) continue;
    const project = root ? "repo:" + root : "project:" + summary.projectKey;
    const source = { backend, threadId, project, repo: !!root };
    const evidence = items.length ? correctionSignals(source, [], items, now) : [];
    if (!usage && !evidence.length) continue;
    if (!projectKey && key && registered?.has(key)) shared.add(project);
    projects.set(project, (projects.get(project) ?? 0) + 1);
    rows.push(...evidence);
    if (usage) sample.push(source);
  }

  const eligible = sample.filter(source => projects.get(source.project)! >= 2 || shared.size > 1 && shared.has(source.project));
  const queue = eligible.slice(0, 24).values();
  const coverage = { eligible: eligible.length, read: 0, failed: 0, omitted: Math.max(0, eligible.length - 24) };
  async function worker() {
    for (const source of queue) {
      signal.throwIfAborted();
      const { backend, threadId } = source;
      const entries = await host.readDreamingEntries({ backend, threadId }).catch(() => undefined);
      if (!entries) {
        coverage.failed++;
        continue;
      }
      coverage.read++;
      if (entries.length > 128) incomplete = true;
      rows.push(...correctionSignals(source, entries, [], now));
    }
  }
  await Promise.all([worker(), worker()]);
  signal.throwIfAborted();
  return { ...correctionReport(rows, now, shared, keys => ledger.correctionOutcomes(keys)), coverage,
    sampled: incomplete || coverage.failed > 0 || coverage.omitted > 0 };
}

export async function scanCorrections(host: DesktopBackendRegistry, ledger: Ledger, now: number, signal: AbortSignal, projectKey?: string) {
  return (await scan(host, ledger, now, signal, projectKey)).corrections.slice(0, 8);
}

// Preview and execution share ranking, suppression and the eight-slot reserve.
export async function dreamingBatch(host: DesktopBackendRegistry, ledger: Ledger, now: number,
  signal: AbortSignal, spend: DreamingCandidate[], projectKey?: string, registered?: ReadonlySet<string>) {
  const { corrections, recurrences, coverage, sampled } = await scan(host, ledger, now, signal, projectKey, registered);
  const inputs = [...corrections.slice(0, 8 - Math.min(2, spend.length)), ...spend].slice(0, 8);
  const omittedFindings = corrections.length + spend.length - inputs.length + Math.max(0, recurrences.length - 4);
  return { inputs, coverage, recurrences: recurrences.slice(0, 4), sampled: sampled || omittedFindings > 0, omittedFindings };
}
