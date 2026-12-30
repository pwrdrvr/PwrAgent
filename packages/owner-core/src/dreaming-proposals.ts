import { createHash } from "node:crypto";
import type { DreamingActor, DreamingProposal, DreamingScope } from "@pwragent/shared/automation-savings";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { affectedRun, type Observation } from "./dreaming-study";

// Only the owner sees these short-lived references. The worker has already
// collapsed tool calls to distinct turns, procedures to pairs, and jobs to runs.
export type DreamingObservation = Observation & {
  projectKey?: string | null;
  backend?: string | null;
  threadId?: string | null;
  retries?: number;
  errors?: number;
};

type SampleCounts = { measuredRuns: number; incidentSamples: number; knownOutcomes: number };
type Group = Pick<DreamingProposal, "source" | "slug" | "projectKey" | "runs" | "tokens" | "micros"
  | "affectedRuns" | "failures" | "retries" | "errors" | "lastAt"> & SampleCounts & { threads: Map<string, DreamingActor> };

function instructions(group: Group) {
  const { slug, source, retries, failures, errors } = group;
  if (source === "role") {
    const failure = slug.split(".").at(-1);
    return {
      kind: "skill" as const, title: "Improve the " + slug + " handoff",
      plan: "Draft one repository skill for the assigned role. "
        + (failure === "context" ? "Replace large handoffs with an artifact reference, a line budget and a short decision log."
          : failure === "blocked" ? "List required inputs and permissions, and stop with the missing prerequisite before dispatch."
          : "Define a bounded retry limit, a stop condition and the evidence the lead needs to recover.")
        + " Check for duplicate guidance before adding a rule.",
      verification: ["Replay two failing handoffs and one successful control with synthetic inputs.",
        "Validate skill frontmatter and report the change in instruction bytes and repeated steps."],
    };
  }
  if (source === "procedure" || source === "token_miser") {
    const [first, second] = slug.split("_then_");
    return {
      kind: "tool" as const, title: "Bound the " + first + " → " + second + " procedure",
      plan: "Implement a read-only adapter from " + first + " to " + second
        + ". Validate structured results, deduplicate matches and page the first 20 with a continuation cursor. Stop on upstream failure.",
      verification: ["Compare paged and original results on empty, duplicate and oversized fixtures.",
        "Inject a first-step failure and assert zero downstream calls. Report output token counts before and after."],
    };
  }
  const failed = group.affectedRuns >= 2 && (failures > 0 || errors > 0);
  return {
    kind: "script" as const,
    title: (failed ? "Diagnose " : "Reduce repeated output from ") + slug,
    plan: failed
      ? "Build a preflight and failure summary for " + slug
        + ". Check prerequisites, classify the first failing stage, preserve the exit status and return one actionable next step."
        + (retries ? " Stop unchanged retries until the failing input changes." : "")
      : "Build a deterministic input-change guard for " + slug
        + ". Key it by revision and relevant inputs. Save a checkpoint only after success and emit a bounded summary of changes.",
    verification: failed
      ? ["Replay missing input, failed and recovered cases with synthetic data.",
        "Check that a repeated failure stays visible and a corrected input runs once. Compare retry counts."]
      : ["Replay identical, changed and failed inputs. Only a repeated success may skip.",
        "Compare calls and output tokens on the same fixture and verify equivalent results."],
  };
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function rankDreaming(rows: DreamingObservation[], scope: DreamingScope,
  resolve: (backend: string, threadId: string) => string | undefined,
  feedback?: (keys: string[]) => Map<string, Pick<DreamingProposal, "status" | "todoId" | "launched" | "actor">>,
  registered?: ReadonlySet<string>) {
  const groups = new Map<string, Group>();
  const projects = new Map<string, string | undefined>();
  let sampled = false;
  for (const row of rows) {
    const { source, slug, backend, threadId } = row;
    if (!/^[\w.-]{1,80}$/.test(slug)) continue;
    if ((backend != null || threadId != null) && (!backend || !isAppServerBackendKind(backend) || !threadId)) {
      sampled = true;
      continue;
    }
    const ref = backend && threadId ? JSON.stringify([backend, threadId]) : undefined;
    // Task edges pin the admitted project. Only older edges need navigation.
    if (row.projectKey != null && registered && !registered.has(row.projectKey)) {
      if (!scope.projectKey || scope.projectKey === row.projectKey) sampled = true;
      continue;
    }
    if (row.projectKey == null && ref && !projects.has(ref)) {
      if (projects.size >= 128) {
        sampled = true;
        continue;
      }
      projects.set(ref, resolve(backend!, threadId!));
    }
    const projectKey = row.projectKey ?? (ref ? projects.get(ref) : undefined);
    // Never reassign a thread to the scanning Agent or an unrelated target.
    if (ref && !projectKey) {
      sampled = true;
      continue;
    }
    if (scope.projectKey && scope.projectKey !== projectKey
      || scope.targetProjectKey && projectKey) continue;
    const key = JSON.stringify([projectKey, source, slug]);
    let group = groups.get(key);
    if (!group) {
      group = { source, slug, projectKey, runs: 0, measuredRuns: 0, tokens: 0, micros: 0, lastAt: 0, threads: new Map(),
        affectedRuns: 0, incidentSamples: 0, knownOutcomes: 0, errors: 0, failures: 0, retries: 0 };
      groups.set(key, group);
    }
    if (ref && backend && isAppServerBackendKind(backend) && threadId) group.threads.set(ref, { backend, threadId });
    group.runs++;
    if (row.micros !== null) {
      group.measuredRuns++;
      group.tokens += row.tokens;
      group.micros += row.micros;
    }
    const incident = affectedRun(row);
    if (incident !== undefined) group.incidentSamples++;
    if (incident) group.affectedRuns++;
    if (row.success !== null) group.knownOutcomes++;
    group.failures += Number(row.success === 0);
    if (row.retries) group.retries++;
    if (row.errors) group.errors++;
    group.lastAt = Math.max(row.at, group.lastAt);
  }
  const ranked = [...groups.values()].filter(g => g.affectedRuns >= 2
    || (g.measuredRuns >= 2 && (g.micros >= 500_000 || g.tokens >= 20_000)));
  ranked.sort((a, b) => b.failures - a.failures || b.retries - a.retries || b.errors - a.errors
    || b.micros - a.micros || b.tokens - a.tokens || b.runs - a.runs
    || a.source.localeCompare(b.source) || a.slug.localeCompare(b.slug)
    || (a.projectKey ?? "").localeCompare(b.projectKey ?? ""));
  const keyed = ranked.map(group => {
    // An explicit destination does not make profile evidence project evidence.
    const identity = [group.projectKey, group.source, group.slug, scope.targetProjectKey];
    const key = "dream-build-" + digest(JSON.stringify(identity));
    return { group, key };
  });
  const prior = feedback?.(keyed.map(row => row.key));
  // Settled cards must not permanently hide lower-ranked new work.
  if (prior?.size) keyed.sort((a, b) => Number(prior.has(a.key)) - Number(prior.has(b.key)));
  const proposals = keyed.slice(0, 8).map(({ group, key }): DreamingProposal & SampleCounts => {
    const { threads, ...counts } = group;
    const detail = (group.projectKey ? "Project" : "Unattributed profile") + " · " + group.source + " · "
      + group.runs + " sampled runs in 7 days · " + threads.size + " linked threads · " + group.failures
      + " failed · " + group.errors + " with errors · " + group.retries + " retried · "
      + group.tokens + " tokens · " + (group.micros > 0
        ? "$" + (group.micros / 1e6).toFixed(2) + " recorded cost" : "Cost not measured");
    // Do not copy a thread's title, prompt or command into evidence.
    const sources = [...threads.keys()].sort().slice(0, 4)
      .map((ref, index) => ({ ...threads.get(ref)!, title: "Source thread " + (index + 1) }));
    return { ...counts, ...scope, key, detail, sources, threads: threads.size, status: "new", ...prior?.get(key), ...instructions(group) };
  });
  return { proposals, sampled: sampled || ranked.length > proposals.length };
}
