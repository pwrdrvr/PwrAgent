import {
  BUILTIN_PR_LATE_WORKFLOW_ID,
  type FactoryLocalItem,
  type FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import { isFactoryProjectTracked, type FactoryTrackingConfigSlice } from "./factory/factory-local-authority";
import type { ForgeRepository } from "./pr-status/forge-tool-contract";

type Config = FactoryTrackingConfigSlice & { workflowLibrary?: FactoryWorkflowLibrarySnapshot };

function enrolled(config: Config | undefined, key: string) {
  const assignment = config?.workflowLibrary?.assignments[key];
  return assignment?.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID && assignment.automation?.mode === "live"
    && isFactoryProjectTracked(key, config) ? assignment.automation : undefined;
}

export function guardFactoryLaunchLocalPr(
  config: Config | undefined, item: Pick<FactoryLocalItem, "ownerProjectKey" | "projectKey" | "threadRef">,
) {
  const automation = enrolled(config, item.ownerProjectKey ?? item.projectKey);
  if (automation && !automation.excludedThreadRefs.includes(item.threadRef)) {
    throw new Error("PR Late owns publication for this branch. Finish review and checks, then use the Factory approval.");
  }
}

// A second thread can target the same branch. Check the target, including owner:branch,
// both before offering an approval and when dispatching a previously approved write.
export async function guardFactoryLaunchCreatePullRequest(
  config: Config | undefined,
  target: { repository: ForgeRepository; head?: string; backend: string; threadId: string },
  canonicalKey: (project: string) => Promise<string | undefined>,
  items: (projects: string[]) => Promise<FactoryLocalItem[]>,
) {
  const { repository, head } = target;
  if (repository.provider !== "github") return;
  const key = normalizeCanonicalRepositoryKey(`${repository.host}/${repository.owner}/${repository.repo}`);
  const projects: string[] = [];
  for (const project of Object.keys(config?.workflowLibrary?.assignments ?? {})) {
    if (!enrolled(config, project)) continue;
    const canonical = await canonicalKey(project);
    if (!canonical || canonical === key) projects.push(project);
  }
  if (!projects.length) return;
  const branch = head?.replace(/^[^:]+:/, "").replace(/^refs\/heads\//, "");
  for (const item of await items(projects)) {
    if (item.branch === branch || (item.backend === target.backend && item.threadId === target.threadId)) {
      guardFactoryLaunchLocalPr(config, item);
    }
  }
}
