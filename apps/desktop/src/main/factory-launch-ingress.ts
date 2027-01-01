import {
  BUILTIN_PR_LATE_WORKFLOW_ID,
  type FactoryLocalItem,
  type FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import { isFactoryProjectTracked, type FactoryTrackingConfigSlice } from "./factory/factory-local-authority";
import { ForgeReadError, type ForgeRepository } from "./pr-status/forge-tool-contract";

type Config = FactoryTrackingConfigSlice & { workflowLibrary?: FactoryWorkflowLibrarySnapshot };
type CreateTarget = { repository: ForgeRepository; head?: string; backend: string; threadId: string };
type CanonicalKey = (project: string) => Promise<string | undefined>;
type LocalItems = (projects: string[]) => Promise<FactoryLocalItem[]>;
type LocalPrTarget = Pick<FactoryLocalItem, "ownerProjectKey" | "projectKey" | "threadRef">;

function enrolled(config: Config | undefined, key: string) {
  const assignment = config?.workflowLibrary?.assignments[key];
  return assignment?.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID && assignment.automation?.mode === "live"
    && isFactoryProjectTracked(key, config) ? assignment.automation : undefined;
}

function enrollmentSnapshot(config: Config | undefined) {
  return JSON.stringify(Object.keys(config?.workflowLibrary?.assignments ?? {}).flatMap((key) => {
    const live = enrolled(config, key);
    return live ? [[key, live.excludedThreadRefs]] : [];
  }));
}

function enrollmentFailure() {
  return new ForgeReadError("cancelled", "Cannot confirm PR Late enrollment.");
}

export async function prepareFactoryLaunchCreate(
  read: () => Config | undefined,
  target: CreateTarget,
  canonicalKey: CanonicalKey,
  items: LocalItems,
) {
  try {
    const config = read();
    const expected = enrollmentSnapshot(config);
    await guardFactoryLaunchCreatePullRequest(config, target, canonicalKey, items);
    return () => {
      // This runs after preparation, inside forge admission. A local read
      // failure must not start the provider's outage cooldown.
      let current: string;
      try {
        current = enrollmentSnapshot(read());
      } catch {
        throw enrollmentFailure();
      }
      if (current !== expected) {
        throw new ForgeReadError("cancelled", "PR Late enrollment changed. Refresh the workflow before publishing.");
      }
    };
  } catch (error) {
    if (error instanceof ForgeReadError) throw error;
    throw enrollmentFailure();
  }
}

export function guardFactoryLaunchLocalPr(config: Config | undefined, item: LocalPrTarget) {
  checkLocalPr(config, item);
}

function checkLocalPr(
  config: Config | undefined, item: LocalPrTarget, exclusions?: Map<string, ReadonlySet<string>>,
) {
  const project = item.ownerProjectKey ?? item.projectKey;
  const automation = enrolled(config, project);
  if (!automation) return;
  if (exclusions) {
    let refs = exclusions.get(project);
    if (!refs) {
      refs = new Set(automation.excludedThreadRefs);
      exclusions.set(project, refs);
    }
    if (refs.has(item.threadRef)) return;
  } else if (automation.excludedThreadRefs.includes(item.threadRef)) {
    return;
  }
  throw new ForgeReadError("forbidden", "PR Late owns publication for this branch. Use create_pull_request from the owning thread on a clean, pushed branch with no unsettled step or review to request one operator confirmation in Factory. Do not use gh to bypass this workflow.");
}

// A second thread can target the same branch. Check the target, including owner:branch,
// both before offering an approval and when dispatching a previously approved write.
export async function guardFactoryLaunchCreatePullRequest(
  config: Config | undefined,
  target: CreateTarget,
  canonicalKey: CanonicalKey,
  items: LocalItems,
  offer?: { base?: string; uxChildRef?(owner: FactoryLocalItem): string | undefined },
) {
  const { repository, head } = target;
  if (repository.provider !== "github") return;
  const qualifier = head?.match(/^([^:]+):/);
  const source = qualifier?.[1] ?? repository.owner;
  const key = normalizeCanonicalRepositoryKey(`${repository.host}/${source}/${repository.repo}`);
  const projects: string[] = [];
  for (const project of Object.keys(config?.workflowLibrary?.assignments ?? {})) {
    if (!enrolled(config, project)) continue;
    const canonical = await canonicalKey(project);
    if (!canonical || canonical === key) projects.push(project);
  }
  if (!projects.length) return;
  const branch = head?.replace(/^[^:]+:/, "").replace(/^refs\/heads\//, "");
  // Multiple threads can share a checkout. Index each matching project once
  // for this inventory only, never across approval and dispatch.
  const exclusions = new Map<string, ReadonlySet<string>>();
  let candidate: FactoryLocalItem | undefined;
  const inventory = await items(projects);
  const self = offer && inventory.find(item => item.threadId === target.threadId && item.backend === target.backend);
  const child = self && offer?.uxChildRef?.(self);
  for (const item of inventory) {
    if (child && item.threadRef === child && item.worktreePath === self?.worktreePath && item.branch === branch
      && !item.agentRunning && !item.run?.running && !item.peer && item.projectKey === self?.projectKey) continue;
    if (item.branch === branch || (item.backend === target.backend && item.threadId === target.threadId)) {
      const project = item.ownerProjectKey ?? item.projectKey;
      const automation = enrolled(config, project);
      if (offer && !candidate && automation && !automation.excludedThreadRefs.includes(item.threadRef)
        && item.threadId === target.threadId && item.backend === target.backend && branch === item.branch
        && source.toLowerCase() === repository.owner.toLowerCase() && await canonicalKey(project) === key
        && item.prMode === "late" && item.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID
        && !item.peer && !item.detached && item.worktreePath && item.headOid && item.git.baseTipCommit
        && item.baseBranch && item.baseBranch !== branch && (!offer.base || item.baseBranch === offer.base)
        && !item.run?.running && item.review.status !== "running" && !item.review.open
        && !item.git.dirtyFiles && !item.git.untrackedFiles && !item.git.rebaseInProgress
        && !item.git.conflictedFiles?.length && item.policyKey && !item.continuation) {
        candidate = item;
        continue;
      }
      if (offer && item === self && automation && !automation.excludedThreadRefs.includes(item.threadRef)) {
        const reason = item.run?.running ? "Wait for the claimed step to settle."
          : item.review?.open || item.review?.status === "running" ? "Finish the review and resolve its findings."
          : offer.base && item.baseBranch !== offer.base ? "Use the configured base branch."
          : item.git?.dirtyFiles || item.git?.untrackedFiles || item.git?.rebaseInProgress || item.git?.conflictedFiles?.length
            ? "Commit or preserve edits and resolve conflicts." : "Refresh the owning thread, branch and repository.";
        throw new ForgeReadError("forbidden", "PR Late cannot confirm this request. " + reason + " Check Factory.");
      }
      checkLocalPr(config, item, exclusions);
    }
  }
  return candidate;
}
