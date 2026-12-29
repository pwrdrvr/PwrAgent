import { rankDreaming, type DreamingObservation } from "@pwragent/owner-core/dreaming-proposals";
import type { DreamingProposal, DreamingScope } from "@pwragent/shared/automation-savings";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { classifyDirectory } from "@pwragent/shared/directory-navigation";
import { workflowCheck, workflowObject } from "@pwragent/shared/workflow-graph";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { automationSavingsStorage } from "../storage/desktop-automation-savings";
import type { ThreadTodoProjectCandidate } from "../thread-todos/thread-todo-projects";

export type DreamingDirectories = (key?: string) => Promise<readonly ThreadTodoProjectCandidate[]>;

export async function dreamingScope(input: unknown, list: DreamingDirectories) {
  const { projectKey, targetProjectKey } = workflowObject(input, ["projectKey", "targetProjectKey"]);
  workflowCheck(projectKey === undefined || targetProjectKey === undefined, "Choose one Dreaming scope");
  const key = projectKey === undefined ? targetProjectKey : projectKey;
  workflowCheck(key === undefined || typeof key === "string" && key.startsWith("directory:")
    && key.length <= 1024 && key.trim() === key, "Dreaming project");
  const projects = new Set((await list(key)).filter(p => p.kind === "directory"
    && p.path && p.localAvailability !== "unconfigured").map(p => p.key));
  workflowCheck(key === undefined || projects.has(key), "Choose a registered local project for Dreaming");
  const scope: DreamingScope = key === undefined ? {} : projectKey === undefined ? { targetProjectKey: key } : { projectKey: key };
  return { scope, projects, key };
}

export function dreamingProject(host: DesktopBackendRegistry, backend: string, threadId: string) {
  if (!isAppServerBackendKind(backend)) return;
  const directories = host.getCachedThreadSummary?.({ backend, threadId })?.linkedDirectories;
  if (directories?.length === 1) return classifyDirectory(directories[0]!).key;
}

export function dreamingProposals(host: DesktopBackendRegistry, store: ReturnType<typeof automationSavingsStorage>,
  rows: DreamingObservation[], { scope, projects }: Awaited<ReturnType<typeof dreamingScope>>) {
  const result = rankDreaming(rows, scope, (backend, threadId) => {
    const key = dreamingProject(host, backend, threadId);
    return key && projects.has(key) ? key : undefined;
  });
  const outcomes = store.builderOutcomes(result.proposals.map(p => p.key));
  for (const proposal of result.proposals) {
    const outcome = outcomes.find(row => row.key === proposal.key);
    if (outcome) Object.assign(proposal, { ...outcome, launched: Boolean(outcome.launched) });
  }
  return result;
}

export function builderCards(proposals: DreamingProposal[], scope: DreamingScope) {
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
    const evidence = { source: p.source, slug: p.slug, projectKey: p.projectKey ?? null };
    return [{ title, detail, key, project, evidence, action: { type: "start_thread", title, prompt,
      workMode: "worktree", executionMode: "default", placement: "top_level" } }];
  }).slice(0, 3);
}
