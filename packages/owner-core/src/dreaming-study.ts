import type { DreamingCandidate, DreamingEvaluation } from "@pwragent/shared/automation-savings";

export const studyWindow = 7 * 86_400_000;
export const dreamingCooldown = 20 * 3_600_000;
export type Observation = {
  errors?: number; retries?: number;
  source: string; slug: string; at: number; tokens: number; micros: number | null; success: number | null;
};
export type Study = Pick<DreamingEvaluation, "id" | "slug" | "startedAt" | "metric" | "before" | "beforeRuns" | "beforeSuccessPct">
  & { source: string; final?: DreamingEvaluation; projectKey?: string | null; targetProjectKey?: string; builderKey?: string };
type Totals = DreamingCandidate & { known: number; successes: number };
const groupKey = (source: string, slug: string) => source + ":" + slug;

// A retry or error is an observed incident even without a final result.
// A missing result alone is not evidence of a clean run.
export function affectedRun(row: Observation) {
  if (row.success === 0 || row.errors || row.retries) return true;
  return row.success === 1 ? false : undefined;
}

function aggregate(rows: Observation[]) {
  const totals = new Map<string, Totals>();
  for (const row of rows) {
    const { source, slug, success, micros, tokens } = row;
    const key = groupKey(source, slug);
    let group = totals.get(key);
    if (!group) {
      group = { source, slug, runs: 0, tokens: 0, micros: 0, known: 0, successes: 0 };
      totals.set(key, group);
    }
    if (success !== null) {
      group.known++;
      group.successes += success;
    }
    if (micros !== null) {
      group.runs++;
      group.tokens += tokens;
      group.micros += micros;
    }
  }
  return totals;
}

export function recurringSpend(rows: Observation[]): DreamingCandidate[] {
  return [...aggregate(rows).values()]
    .filter(g => g.runs >= 2 && (g.micros >= 500_000 || g.tokens >= 20_000))
    .sort((a, b) => b.micros - a.micros || b.tokens - a.tokens || a.slug.localeCompare(b.slug))
    .slice(0, 8)
    .map(({ source, slug, runs, tokens, micros }) => ({ source, slug, runs, tokens, micros }));
}

function average(group: Totals, metric: Study["metric"]) {
  return (metric === "usd" ? group.micros / 1e6 : group.tokens) / group.runs;
}

function compareAverages(study: Omit<Study, "source">, group: Totals) {
  // Recover the integer total from the stored mean. Compare in micros or
  // tokens before rounding for display. Exactly +/-10% stays neutral.
  const scale = study.metric === "usd" ? 1e6 : 1;
  const before = BigInt(Math.round(study.before * scale * study.beforeRuns)) * BigInt(group.runs);
  const after = BigInt(study.metric === "usd" ? group.micros : group.tokens) * BigInt(study.beforeRuns);
  return after * 10n < before * 9n ? "improved" : after * 10n > before * 11n ? "regressed" : "unchanged";
}

export function startStudy(rows: Observation[], source: string, slug: string, id: string, startedAt: number): Study {
  const group = aggregate(rows).get(groupKey(source, slug));
  if (!group || group.runs < 2) throw new Error("Insufficient recent evidence. Preview the scan again.");
  const metric = group.micros > 0 ? "usd" : "tokens";
  const before = average(group, metric);
  if (!before) throw new Error("No measurable baseline for this proposal.");
  return { source, slug, id, startedAt, metric, before, beforeRuns: group.runs,
    ...(group.known ? { beforeSuccessPct: 100 * group.successes / group.known } : {}) };
}

// Compare like-for-like observations. Disappearance does not demonstrate
// success. A worse success rate always outweighs a lower observed cost.
export function evaluateStudies(studies: Study[], rows: Observation[], now: number): DreamingEvaluation[] {
  const byKey = new Map<string, Observation[]>();
  for (const row of rows) {
    const key = groupKey(row.source, row.slug);
    const list = byKey.get(key);
    if (list) list.push(row);
    else byKey.set(key, [row]);
  }
  return studies.map(({ source, final, projectKey, builderKey: _builderKey, ...study }) => {
    if (final) return final;
    const evaluation = projectKey ? { ...study, projectKey } : study;
    const key = groupKey(source, study.slug);
    const until = study.startedAt + studyWindow;
    const sample = (byKey.get(key) ?? []).filter(r => r.at > study.startedAt && r.at <= Math.min(now, until));
    if (study.metric === "failurePct") {
      let affected = 0, afterRuns = 0, successes = 0, known = 0;
      for (const row of sample) {
        const incident = affectedRun(row);
        if (incident !== undefined) afterRuns++;
        if (incident) affected++;
        if (row.success !== null) known++;
        if (row.success === 1) successes++;
      }
      const after = afterRuns ? 100 * affected / afterRuns : undefined;
      const afterSuccessPct = known ? 100 * successes / known : undefined;
      const status = after === undefined || afterRuns < 2 ? now < until ? "collecting" : "inconclusive"
        : afterSuccessPct !== undefined && study.beforeSuccessPct !== undefined && afterSuccessPct < study.beforeSuccessPct
          ? "regressed" : after < study.before ? "improved" : after > study.before ? "regressed" : "unchanged";
      return { ...evaluation, afterRuns, after, afterSuccessPct, status };
    }
    const group = aggregate(sample).get(key);
    const after = group?.runs ? average(group, study.metric) : undefined;
    const afterSuccessPct = group?.known ? 100 * group.successes / group.known : undefined;
    const worse = afterSuccessPct !== undefined && study.beforeSuccessPct !== undefined && afterSuccessPct < study.beforeSuccessPct;
    const status = worse ? "regressed"
      : after === undefined || !group || group.runs < 2 ? now < until ? "collecting" : "inconclusive"
      : compareAverages(study, group);
    return { ...evaluation, afterRuns: group?.runs ?? 0, after, afterSuccessPct, status };
  });
}
