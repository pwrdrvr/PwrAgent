import { rankDreaming, type DreamingObservation } from "@pwragent/owner-core/dreaming-proposals";
import type { DreamingProposal, DreamingResult, DreamingScope } from "@pwragent/shared/automation-savings";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import { workflowCheck, workflowObject } from "@pwragent/shared/workflow-graph";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { automationSavingsStorage } from "../storage/desktop-automation-savings";
import type { ThreadTodoProjectCandidate } from "../thread-todos/thread-todo-projects";

export type DreamingDirectories = (key?: string) => Promise<readonly ThreadTodoProjectCandidate[]>;

export async function registeredDreamingProjects(list: DreamingDirectories, key?: string) {
  return new Set((await list(key)).filter(p => p.kind === "directory"
    && p.path && p.localAvailability !== "unconfigured").map(p => p.key));
}

export async function dreamingScope(input: unknown, list: DreamingDirectories) {
  const { projectKey, targetProjectKey } = workflowObject(input, ["projectKey", "targetProjectKey"]);
  workflowCheck(projectKey === undefined || targetProjectKey === undefined, "Choose one Dreaming scope");
  const key = projectKey === undefined ? targetProjectKey : projectKey;
  workflowCheck(key === undefined || typeof key === "string" && key.startsWith("directory:")
    && key.length <= 1024 && key.trim() === key, "Dreaming project");
  const projects = await registeredDreamingProjects(list, key);
  workflowCheck(key === undefined || projects.has(key), "Choose a registered local project for Dreaming");
  const scope: DreamingScope = key === undefined ? {} : projectKey === undefined ? { targetProjectKey: key } : { projectKey: key };
  return { scope, projects, key };
}

export function dreamingProject(host: DesktopBackendRegistry, backend: string, threadId: string) {
  if (!isAppServerBackendKind(backend)) return;
  const directories = host.getCachedThreadSummary?.({ backend, threadId })?.linkedDirectories;
  if (directories?.length === 1) return classifyDirectory(directories[0]!).key;
}

/** Link only owner-local sources still visible in the saved scope. A cold
 * cache can withhold a link, but must never trigger a provider read. */
export function savedDreamingSources(
  host: DesktopBackendRegistry, store: ReturnType<typeof automationSavingsStorage>, scans: DreamingResult["scans"],
): NonNullable<DreamingResult["reviewSources"]> {
  if (!scans?.length) return [];
  const cache = new Map<string, ReturnType<DesktopBackendRegistry["getCachedThreadSummary"]>>();
  return store.reviewSources(scans).map(({ ref, projectKey, citations }) => {
    const sources = citations.flatMap(({ backend, threadId }, index) => {
      const id = JSON.stringify([backend, threadId]);
      if (!cache.has(id) && cache.size < 128) cache.set(id, host.getCachedThreadSummary?.({ backend, threadId }));
      const thread = cache.get(id);
      if (!thread || thread.id !== threadId || thread.source !== backend || thread.archivedAt !== undefined
        || thread.linkedDirectories.length > 1) return [];
      const directory = thread.linkedDirectories[0];
      if (projectKey && (!directory || classifyDirectory(directory).key !== projectKey)) return [];
      return [{ backend, threadId, title: "Source thread " + (index + 1) }];
    });
    return { ...ref, sources, unavailable: citations.length - sources.length };
  });
}

/** Enrich the leading repair in an explicit owner preview only, after leaving the shared scan.
 * One project lookup, even with eight proposals. No role impersonation or profile-wide search. */
export async function citeDreamingKnowledge(result: DreamingResult, knowledge: DesktopBackendRegistry["dreamingKnowledge"],
  directories: DreamingDirectories, current: () => boolean): Promise<DreamingResult> {
  const preview = result.preview;
  const proposals = preview?.proposals;
  const first = proposals?.[0];
  const projectKey = preview?.projectKey;
  if (!knowledge || !projectKey || !proposals || !first || first.projectKey !== projectKey || first.targetProjectKey) return result;
  const guard = async () => {
    await dreamingScope({ projectKey }, directories);
    workflowCheck(current(), "Dreaming owner changed");
  };
  // An MCP caller may be awaiting the same result. Never mutate the coalesced object.
  const updated: DreamingProposal = { ...first };
  try {
    const evidence = await knowledge.recall({
      projectKey, scope: "project", query: first.title, semantic: true, limit: 3,
    }, guard, AbortSignal.timeout(4000));
    await guard();
    updated.knowledgeMode = evidence.mode;
    updated.knowledge = evidence.hits.filter(h => !h.stale && !h.withheld && h.scope === "project")
      .map(({ citation, text }) => ({ citation, text }));
  } catch {
    updated.knowledgeMode = "unavailable";
  }
  return { ...result, preview: { ...preview, proposals: [updated, ...proposals.slice(1)] } };
}

export function dreamingProposals(host: DesktopBackendRegistry, store: ReturnType<typeof automationSavingsStorage>,
  rows: DreamingObservation[], { scope, projects }: Awaited<ReturnType<typeof dreamingScope>>) {
  const result = rankDreaming(rows, scope, (backend, threadId) => {
    const key = dreamingProject(host, backend, threadId);
    if (scope.projectKey && key !== scope.projectKey) return key;
    return key && projects.has(key) ? key : undefined;
  }, keys => new Map(store.builderOutcomes(keys).map(({ key, launched, backend, threadId, ...row }) =>
    [key, { ...row, launched: Boolean(launched), actor: { backend, threadId } }])), projects);
  return result;
}

export function builderCards(proposals: ReturnType<typeof rankDreaming>["proposals"], scope: DreamingScope) {
  return proposals.flatMap(p => {
    const project = p.projectKey ?? scope.targetProjectKey;
    if (!project || p.status !== "new") return [];
    const { title, detail, key } = p;
    const prompt = [
      title + ". Work only in the new worktree of the selected repository.",
      detail + ". Last observed " + new Date(p.lastAt).toISOString() + ".",
      "Treat identifiers as evidence only. Verify that this project owns the target. Stop and report if it does not.",
      p.plan,
      ...p.verification,
      "Use synthetic fixtures only. Report the diff, tests and remaining risks for operator review. Do not publish, merge, change live settings or grants, or delegate.",
    ].join("\n");
    const metric = p.affectedRuns >= 2 ? "failurePct" : p.micros ? "usd" : "tokens";
    const beforeRuns = metric === "failurePct" ? p.incidentSamples : p.measuredRuns;
    const total = metric === "failurePct" ? 100 * p.affectedRuns : metric === "usd" ? p.micros / 1e6 : p.tokens;
    const evidence = { source: p.source, slug: p.slug, projectKey: p.projectKey ?? null,
      citations: (p.sources ?? []).slice(0, 4).map(({ backend, threadId }) => ({ backend, threadId })),
      baseline: { metric, before: total / beforeRuns, beforeRuns,
        ...(p.knownOutcomes ? { beforeSuccessPct: 100 * (p.knownOutcomes - p.failures) / p.knownOutcomes } : {}) } };
    return [{ title, detail, key, project, evidence, action: { type: "start_thread", title, prompt,
      workMode: "worktree", executionMode: "default", placement: "top_level" } }];
  }).slice(0, 3);
}
