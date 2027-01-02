import {
  BUILTIN_PR_LATE_WORKFLOW_ID,
  factoryBlockingReason,
  factoryHandbackMismatchReason,
  type FactoryLocalItem,
  type FactoryWorkflowLibrarySnapshot,
} from "@pwragent/shared/factory-workflow";
import { normalizeCanonicalRepositoryKey } from "@pwragent/shared/factory-federation";
import { isFactoryProjectTracked, type FactoryTrackingConfigSlice } from "./factory/factory-local-authority";
import { factoryHandbackEnrollmentDigest } from "./factory/factory-publication-handback";
import { ForgeReadError, type ForgeRepository } from "./pr-status/forge-tool-contract";

type Config = FactoryTrackingConfigSlice & { workflowLibrary?: FactoryWorkflowLibrarySnapshot };
type CreateTarget = { repository: ForgeRepository; head?: string; backend: string; threadId: string };
type CanonicalKey = (project: string) => Promise<string | undefined>;
type LocalItems = (projects: string[]) => Promise<FactoryLocalItem[]>;
type LocalPrTarget = Pick<FactoryLocalItem, "ownerProjectKey" | "projectKey" | "threadRef"> & Partial<Pick<
  FactoryLocalItem,
  "run" | "worktreePath" | "branch" | "detached" | "headOid" | "baseBranch" | "policyKey"
>>;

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
  const handback = item.run?.handback;
  if (handback && (handback.state === "active" || handback.state === "publishing")) {
    const mismatch = factoryHandbackMismatchReason(handback, {
      projectKey: item.projectKey,
      ownerProjectKey: item.ownerProjectKey,
      worktreePath: item.worktreePath,
      branch: item.branch,
      detached: item.detached,
      headOid: item.headOid,
      baseBranch: item.baseBranch,
      policyKey: item.policyKey,
      requireCheckout: true,
    });
    if (!mismatch) {
      throw new ForgeReadError("forbidden", "Publication is handed to the thread. Return it to PR Late first.");
    }
  }
  checkLocalPr(config, item);
}

function checkLocalPr(
  config: Config | undefined, item: LocalPrTarget, exclusions?: Map<string, ReadonlySet<string>>,
  otherThread = false,
  prefix = "",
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
  if (otherThread) {
    throw new ForgeReadError(
      "forbidden",
      "PR Late owns publication for this branch, and another thread also uses it. Open Factory to see which one. Do not use gh to bypass this workflow.",
    );
  }
  throw new ForgeReadError(
    "forbidden",
    `${prefix}PR Late owns publication for this branch. Use create_pull_request from the owning thread on a clean, pushed branch with no unsettled step or review to request one operator confirmation in Factory. Do not use gh to bypass this workflow.`,
  );
}

function isRunningActiveClaim(item: FactoryLocalItem): boolean {
  const running = item.run?.running;
  if (!running) return false;
  if (running.uxHold || running.quotaHold) return false;
  return true;
}

function stepLabelOf(item: FactoryLocalItem, stepId: string): string {
  return item.plan?.find((entry) => entry.step.id === stepId)?.step.label ?? stepId;
}

export interface FactoryLaunchCreateOffer {
  base?: string;
  draft?: boolean;
  uxChildRef?(owner: FactoryLocalItem): string | undefined;
  isUxChild?(owner: FactoryLocalItem, candidate: FactoryLocalItem): boolean;
}

// A second thread can target the same branch. Check the target, including owner:branch,
// both before offering an approval and when dispatching a previously approved write.
export async function guardFactoryLaunchCreatePullRequest(
  config: Config | undefined,
  target: CreateTarget,
  canonicalKey: CanonicalKey,
  items: LocalItems,
  offer?: FactoryLaunchCreateOffer,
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
  const isExcluded = (project: string, automation: NonNullable<ReturnType<typeof enrolled>>, threadRef: string) => {
    let refs = exclusions.get(project);
    if (!refs) {
      refs = new Set(automation.excludedThreadRefs);
      exclusions.set(project, refs);
    }
    return refs.has(threadRef);
  };
  const inventory = await items(projects);

  // Resolve the owning row BEFORE the inventory loop so a UX child or sibling
  // row never masks the owning thread's actual blocking reason or handback state.
  const self = inventory.find((item) => item.threadId === target.threadId && item.backend === target.backend);
  const selfProject = self ? (self.ownerProjectKey ?? self.projectKey) : undefined;
  const selfAutomation = self && selfProject ? enrolled(config, selfProject) : undefined;
  const selfEnrolled = Boolean(self && selfProject && selfAutomation && !isExcluded(selfProject, selfAutomation, self.threadRef));

  const knownChildRef = self && offer?.uxChildRef?.(self);
  const matchesUxChild = (candidate: FactoryLocalItem): boolean => {
    if (!self || candidate === self) return false;
    if (offer?.isUxChild?.(self, candidate)) return true;
    return Boolean(
      knownChildRef
      && candidate.threadRef === knownChildRef
      && candidate.worktreePath === self.worktreePath
      && branch
      && candidate.branch === branch
      && !candidate.peer
      && candidate.projectKey === self.projectKey,
    );
  };

  let activeUxChild = false;
  let otherThreadOnBranch: FactoryLocalItem | undefined;
  for (const item of inventory) {
    if (item === self) continue;
    if (matchesUxChild(item)) {
      if (item.agentRunning || item.run?.running) activeUxChild = true;
      continue;
    }
    if (branch && item.branch === branch) {
      const project = item.ownerProjectKey ?? item.projectKey;
      const automation = enrolled(config, project);
      if (automation && !isExcluded(project, automation, item.threadRef)) {
        otherThreadOnBranch ??= item;
      }
    }
  }

  if (self && selfEnrolled && selfProject) {
    const handback = self.run?.handback;
    const enrollment = factoryHandbackEnrollmentDigest(selfProject, config, self.threadRef);
    const activeHandback = handback && (handback.state === "active" || handback.state === "publishing")
      ? handback : undefined;
    if (branch && self.branch && branch !== self.branch) {
      if (otherThreadOnBranch) {
        checkLocalPr(config, otherThreadOnBranch, exclusions);
      }
      if (activeHandback) {
        throw new ForgeReadError(
          "forbidden",
          `Publication is handed to this thread only for branch ${activeHandback.branch} at ${activeHandback.headOid.slice(0, 10)}.`,
        );
      }
      checkLocalPr(config, self, exclusions);
    }
    if (activeHandback) {
      const mismatch = factoryHandbackMismatchReason(activeHandback, {
        projectKey: selfProject,
        worktreePath: self.worktreePath,
        branch: self.branch,
        detached: self.detached,
        headOid: self.headOid,
        baseBranch: self.baseBranch,
        policyKey: self.policyKey,
        enrollment,
        requireCheckout: true,
      });
      if (mismatch) {
        throw new ForgeReadError(
          "forbidden",
          `The handback for ${activeHandback.headOid.slice(0, 10)} ended because ${mismatch}. PR Late owns publication again. Check Factory.`,
        );
      }
      if (!offer) {
        throw new ForgeReadError(
          "forbidden",
          "Publication is handed to this thread. Call create_pull_request during a turn in this thread.",
        );
      }
      if (self.git?.dirtyFiles || self.git?.untrackedFiles || self.git?.rebaseInProgress || self.git?.conflictedFiles?.length) {
        throw new ForgeReadError(
          "forbidden",
          `Publication is handed to this thread for ${activeHandback.headOid.slice(0, 10)}. Set aside uncommitted edits first. A new commit ends the handback.`,
        );
      }
      if (activeUxChild) {
        throw new ForgeReadError(
          "forbidden",
          "PR Late can't confirm this request. The UX child is still running on this checkout. Wait for it to finish, then check Factory.",
        );
      }
      if (self.review?.open || self.review?.status === "running") {
        throw new ForgeReadError(
          "forbidden",
          "PR Late cannot confirm this request. Finish the review and resolve its findings. Check Factory.",
        );
      }
      if (offer.base && self.baseBranch !== offer.base) {
        throw new ForgeReadError(
          "forbidden",
          "PR Late cannot confirm this request. Use the configured base branch. Check Factory.",
        );
      }
      const heldClaimOk = !self.run?.running || Boolean(
        activeHandback.heldClaim
        && self.run.running.uxHold
        && self.run.running.stepId === activeHandback.heldClaim.stepId
        && self.run.running.claim?.claimId === activeHandback.heldClaim.claimId,
      );
      if (!heldClaimOk) {
        const label = stepLabelOf(self, self.run!.running!.stepId);
        throw new ForgeReadError(
          "forbidden",
          `PR Late can't confirm this request. ${label} is running. Wait for it to finish, then check Factory.`,
        );
      }
      if (otherThreadOnBranch) {
        checkLocalPr(config, otherThreadOnBranch, exclusions, true);
      }
      if (branch && self.branch && branch === self.branch
        && source.toLowerCase() === repository.owner.toLowerCase()
        && await canonicalKey(selfProject) === key
        && self.prMode === "late" && self.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID
        && !self.peer && !self.detached && self.worktreePath && self.headOid && self.git.baseTipCommit
        && self.baseBranch && self.baseBranch !== branch && self.policyKey && !self.continuation) {
        return self;
      }
      throw new ForgeReadError(
        "forbidden",
        "PR Late cannot confirm this request. Refresh the owning thread, branch and repository. Check Factory.",
      );
    }

    // No active handback: check ended handback note, active working claim, active UX child, then blocking reason.
    const endedHandback = handback?.state === "ended" && handback.endReason ? handback : undefined;
    const endedPrefix = endedHandback
      ? `The handback for ${endedHandback.headOid.slice(0, 10)} ended because ${endedHandback.endReason}. `
      : "";
    if (isRunningActiveClaim(self)) {
      const label = stepLabelOf(self, self.run!.running!.stepId);
      throw new ForgeReadError(
        "forbidden",
        `${endedPrefix}PR Late can't confirm this request. ${label} is running. Wait for it to finish, then check Factory.`,
      );
    }
    if (activeUxChild) {
      throw new ForgeReadError(
        "forbidden",
        `${endedPrefix}PR Late can't confirm this request. The UX child is still running on this checkout. Wait for it to finish, then check Factory.`,
      );
    }
    const blocking = factoryBlockingReason(self);
    if (blocking && !(offer && blocking.source === "unconfirmed_pr")) {
      const head10 = (blocking.headOid ?? self.headOid ?? "").slice(0, 10) || "current head";
      const guidance = blocking.source === "quota"
        ? "Tell the operator. Factory continues when plan quota returns, or they can check project budget in Factory."
        : blocking.source === "unconfirmed_pr"
          ? "Tell the operator. Check GitHub for the unconfirmed PR first before creating another pull request."
          : "Tell the operator. In Factory, they can fix this step or choose Hand back publication for this commit.";
      throw new ForgeReadError(
        "forbidden",
        `${endedPrefix}PR Late can't confirm this request. ${blocking.stepLabel} is blocked at ${head10}: ${blocking.reason} ${guidance} Do not use gh to bypass this workflow.`,
      );
    }
    if (self.review?.open || self.review?.status === "running") {
      if (offer) {
        throw new ForgeReadError(
          "forbidden",
          `${endedPrefix}PR Late cannot confirm this request. Finish the review and resolve its findings. Check Factory.`,
        );
      }
    }
    if (offer && offer.base && self.baseBranch !== offer.base) {
      throw new ForgeReadError(
        "forbidden",
        `${endedPrefix}PR Late cannot confirm this request. Use the configured base branch. Check Factory.`,
      );
    }
    if (offer && (self.git?.dirtyFiles || self.git?.untrackedFiles || self.git?.rebaseInProgress || self.git?.conflictedFiles?.length)) {
      throw new ForgeReadError(
        "forbidden",
        `${endedPrefix}PR Late cannot confirm this request. Commit or preserve edits and resolve conflicts. Check Factory.`,
      );
    }
    if (otherThreadOnBranch) {
      checkLocalPr(config, otherThreadOnBranch, exclusions, true);
    }
    if (offer
      && branch && self.branch && branch === self.branch
      && source.toLowerCase() === repository.owner.toLowerCase()
      && await canonicalKey(selfProject) === key
      && self.prMode === "late" && self.workflowId === BUILTIN_PR_LATE_WORKFLOW_ID
      && !self.peer && !self.detached && self.worktreePath && self.headOid && self.git.baseTipCommit
      && self.baseBranch && self.baseBranch !== branch && (!offer.base || self.baseBranch === offer.base)
      && !self.run?.running && self.review.status !== "running" && !self.review.open
      && !self.git.dirtyFiles && !self.git.untrackedFiles && !self.git.rebaseInProgress
      && !self.git.conflictedFiles?.length && self.policyKey && !self.continuation) {
      return self;
    }
    if (offer) {
      throw new ForgeReadError(
        "forbidden",
        `${endedPrefix}PR Late cannot confirm this request. Refresh the owning thread, branch and repository. Check Factory.`,
      );
    }
    checkLocalPr(config, self, exclusions, false, endedPrefix);
  }

  // Caller is not the enrolled owning thread: keep diagnostics private.
  if (otherThreadOnBranch) {
    checkLocalPr(config, otherThreadOnBranch, exclusions);
  }
  for (const item of inventory) {
    if (item === self) continue;
    if ((branch && item.branch === branch) || (item.backend === target.backend && item.threadId === target.threadId)) {
      checkLocalPr(config, item, exclusions);
    }
  }
  return undefined;
}
