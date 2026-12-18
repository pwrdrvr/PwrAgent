import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BUILTIN_PR_LATE_WORKFLOW_ID, factoryOpenPrAuthority } from "@pwragent/shared/factory-workflow";
import { defaultThreadGitRunner, type ThreadGitRunner } from "./app-server/thread-git-actions";
import type { FactoryLaunchInput, FactoryLaunchResult } from "./factory-automatic-scheduler";
import {
  assertFactoryLaunchSignatures,
  pushFactoryLaunchHead,
  readFactoryLaunchRemote,
  refreshFactoryLaunchBase,
  type FactoryLaunchTarget,
} from "./factory-launch-git";
import { createFactoryLaunchPull, factoryLaunchDescription, findFactoryLaunchPull } from "./factory-launch-forge";
import type { ForgeCiClient } from "./pr-status/forge-ci-client";
import type { GitHubRepoRef } from "./pr-status/git-remote";

export interface FactoryLaunchPublication {
  projectKey: string;
  repository: string;
  prNumber: number;
  prUrl: string;
  prTitle?: string;
  headOid: string;
  baseOid: string;
  reviewedHeadOid?: string;
  threadRef: string;
  threadBackend: string;
  threadId: string;
  threadInstanceId?: string;
}

export interface FactoryLaunchPublicationPorts {
  resolveOrigin(input: FactoryLaunchInput): Promise<GitHubRepoRef & { remoteName?: string }>;
  requestGithub: ForgeCiClient["requestGithub"];
  attach(input: FactoryLaunchInput, prUrl: string): Promise<void>;
}

interface PublisherPorts extends FactoryLaunchPublicationPorts {
  evidenceDir: string;
  validate(input: FactoryLaunchInput): Promise<void>;
  validateReview(input: FactoryLaunchInput): Promise<void>;
  observePublication(publication: FactoryLaunchPublication): Promise<unknown>;
  git?: ThreadGitRunner;
}

function assertEligible(input: FactoryLaunchInput) {
  const { item, automation } = input;
  if (item.workflowId !== BUILTIN_PR_LATE_WORKFLOW_ID || !input.policyKey || item.policyKey !== input.policyKey
    || item.peer || (item.ownerProjectKey ?? item.projectKey) !== input.ownerProjectKey
    || item.threadId !== input.threadId || item.backend !== input.backend || item.worktreePath !== input.worktreePath
    || item.branch !== input.branch || item.headOid !== input.headOid || item.baseBranch !== input.baseBranch
    || item.git.baseTipCommit !== input.baseOid || item.agentRunning || item.detached || item.git.rebaseInProgress
    || item.git.dirtyFiles || item.git.untrackedFiles || item.git.conflictedFiles?.length
    || item.review.status === "running" || item.review.open > 0 || !input.claimId
    || automation.mode !== "live" || automation.paused || automation.excludedThreadRefs.includes(item.threadRef)) {
    throw new Error("Wait for a settled, clean PR Late branch under the current project policy.");
  }
}

function reviewFor(input: FactoryLaunchInput) {
  const done = input.item.run?.done;
  const exact = (id: string) => {
    const row = done?.findLast((entry) => entry.stepId === id);
    if (!row || row.headOid !== input.headOid || row.baseOid !== input.baseOid || row.policyKey !== input.policyKey) {
      throw new Error(`Repeat ${id} for the current commit, base and policy.`);
    }
    return row;
  };
  exact("investigate");
  const review = exact("review");
  if (review.reviewedHeadOid !== input.headOid || !review.reviewId) {
    throw new Error("Independent review has not verified the final commit.");
  }
  if (input.step.kind === "open_pr") {
    exact("rebase");
    if (!exact("verify").verification?.signature) throw new Error("Missing signed verification receipt.");
  }
  return review;
}

function completed(input: FactoryLaunchInput, detail: string, headOid = input.headOid, baseOid = input.baseOid): FactoryLaunchResult {
  return {
    status: "completed", detail,
    evidence: { stepId: input.step.id, at: Date.now(), headOid, baseOid, policyKey: input.policyKey, detail },
  };
}

// The run owns admission. An exclusive owner-profile receipt also fences distinct
// runs targeting one branch and survives a lost response or a process restart.
function publicationReceipts(dir: string, target: FactoryLaunchTarget, input: FactoryLaunchInput) {
  const { host, owner, repo } = target.origin;
  const branch = [host.toLowerCase(), owner.toLowerCase(), repo.toLowerCase(), target.branch];
  const digest = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
  const key = digest(branch);
  const root = join(dir, "publication");
  const path = (effect: string) => join(root, `${key}.${effect}`);
  const identity = digest([input.backend, input.threadId, input.ownerProjectKey, input.worktreePath,
    input.headOid, input.baseOid, input.policyKey, input.baseBranch]);
  const prior = async (effect: string) => {
    try {
      return await readFile(path(effect), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const reserve = async (effect: string) => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    try {
      await writeFile(path(effect), identity, { flag: "wx", mode: 0o600, flush: true });
    } catch {
      throw new Error("Publication already started or its receipt is unavailable. Reconcile the branch before retrying.");
    }
  };
  return { identity, prior, reserve };
}

async function publishFactoryLaunch(
  ports: PublisherPorts, input: FactoryLaunchInput, target: FactoryLaunchTarget, git: ThreadGitRunner,
): Promise<FactoryLaunchResult> {
  const review = reviewFor(input);
  if (!input.approved && (input.openPrAuthority !== "auto_ready" || factoryOpenPrAuthority(input.step) !== "auto_ready")) {
    return { status: "blocked", reason: `Approve one ready PR for ${input.headOid} against ${input.baseOid} in Factory.` };
  }
  const authorize = async () => {
    assertEligible(input);
    await ports.validateReview(input);
    await ports.validate(input);
    await input.authorize();
  };
  await authorize();
  await assertFactoryLaunchSignatures(target, git);
  const receipts = publicationReceipts(ports.evidenceDir, target, input);
  const lookup = () => findFactoryLaunchPull(target, ports.requestGithub);
  const remote = () => readFactoryLaunchRemote(target, git);
  const head = await remote();
  let pull = await lookup();
  const prior = await receipts.prior("create");
  if (pull) {
    if (head !== input.headOid || prior !== receipts.identity) {
      throw new Error("This branch already has a PR. Reconcile it before any further publication.");
    }
  } else {
    if (prior !== undefined) throw new Error("A previous PR request is unconfirmed. Check the forge before retrying.");
    const description = await factoryLaunchDescription(input, git);
    if (head !== input.headOid) {
      if (head !== null) {
        // Never turn initial publication into an authorized repair or overwrite unseen work.
        await git(input.worktreePath, ["merge-base", "--is-ancestor", head, input.headOid]);
      }
      await pushFactoryLaunchHead({
        ...target, expectedRemoteOid: head,
        authorize: async () => {
          if (await lookup() || await remote() !== head) throw new Error("PR or remote branch changed before pushing.");
          await authorize();
          await receipts.reserve(`push-${input.headOid}`);
        },
      }, git);
    }
    if (await lookup()) throw new Error("A PR appeared for this branch. Refresh Factory.");
    pull = await createFactoryLaunchPull(target, ports.requestGithub, description, async () => {
      if (await remote() !== input.headOid) throw new Error("The remote no longer contains the verified commit.");
      await authorize();
      await receipts.reserve("create");
    });
  }
  await ports.attach(input, pull.prUrl);
  await ports.observePublication({
    ...pull, projectKey: input.ownerProjectKey, repository: `${target.origin.owner}/${target.origin.repo}`,
    threadRef: input.item.threadRef, threadBackend: input.backend, threadId: input.threadId,
    headOid: input.headOid, baseOid: input.baseOid, reviewedHeadOid: review.reviewedHeadOid,
  });
  return completed(input, `Ready PR #${pull.prNumber} • ${pull.prUrl}`);
}

export function createFactoryLaunchPublisher(ports: PublisherPorts) {
  const git = ports.git ?? defaultThreadGitRunner;
  async function advance(input: FactoryLaunchInput): Promise<FactoryLaunchResult> {
    try {
      assertEligible(input);
      await input.authorize();
      const origin = await ports.resolveOrigin(input);
      const target = { ...input, origin, remote: origin.remoteName ?? "origin" };
      if (input.step.kind === "open_pr") return await publishFactoryLaunch(ports, input, target, git);
      if (input.step.kind !== "rebase") throw new Error("Expected a refresh or publication step.");
      reviewFor(input);
      await ports.validateReview(input);
      if (await findFactoryLaunchPull(target, ports.requestGithub)) throw new Error("This branch already has a PR.");
      const { headOid, baseOid } = await refreshFactoryLaunchBase(target, git);
      const changed = headOid !== input.headOid || baseOid !== input.baseOid;
      return completed(input, changed ? "Branch or base changed. Repeat investigation, review and checks." : "Base refreshed.", headOid, baseOid);
    } catch (error) {
      return { status: "blocked", reason: error instanceof Error ? error.message : "Cannot verify publication. Refresh Factory." };
    }
  }
  return { advance };
}
