import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { lock } from "proper-lockfile";
import { activeFactoryHandback, BUILTIN_PR_LATE_WORKFLOW_ID, factoryOpenPrAuthority } from "@pwragent/shared/factory-workflow";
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
  resolveOrigin(input: FactoryLaunchInput): Promise<GitHubRepoRef & { remoteName?: string; assertForge?: () => void }>;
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
  if (activeFactoryHandback(item)) {
    throw new Error("Publication is handed to the thread. Return it to PR Late first.");
  }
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
/**
 * Checks whether any durable create receipt (base `.create` or closed-PR generation
 * `.create-after-<n>`) for this branch exists on disk without a matching `.delivered*` receipt.
 */
export async function hasPendingCreateReceiptForBranch(
  dir: string,
  origin: Pick<GitHubRepoRef, "host" | "owner" | "repo">,
  branch: string,
): Promise<boolean> {
  const key = createHash("sha256")
    .update(JSON.stringify([origin.host.toLowerCase(), origin.owner.toLowerCase(), origin.repo.toLowerCase(), branch]))
    .digest("hex");
  const root = join(dir, "publication");
  let entries: string[];
  try {
    entries = await readdir(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return true;
  }
  const names = new Set(entries);
  const prefix = `${key}.create`;
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const suffix = name.slice(prefix.length);
    if (suffix !== "" && !/^-after-\d+$/.test(suffix)) continue;
    if (!names.has(`${key}.delivered${suffix}`)) return true;
  }
  return false;
}

export function publicationReceipts(
  dir: string, target: FactoryLaunchTarget,
  input: Pick<FactoryLaunchInput, "backend" | "threadId" | "ownerProjectKey" | "worktreePath" | "headOid" | "baseOid" | "policyKey" | "baseBranch" | "claimId">,
) {
  const { host, owner, repo } = target.origin;
  const branch = [host.toLowerCase(), owner.toLowerCase(), repo.toLowerCase(), target.branch];
  const digest = (values: unknown[]) => createHash("sha256").update(JSON.stringify(values)).digest("hex");
  const key = digest(branch);
  const root = join(dir, "publication");
  const path = (effect: string) => join(root, `${key}.${effect}`);
  const thread = [input.backend, input.threadId, input.ownerProjectKey, input.worktreePath];
  const pushOwner = digest(thread);
  const identity = digest([...thread, input.headOid, input.baseOid, input.policyKey, input.baseBranch, input.claimId]);
  // Only the caller that made this reservation may undo it, and only for
  // evidence that the create never ran or was definitively refused.
  const cancelUnsent = async (effect: string) => {
    if (await prior(effect) === identity) await unlink(path(effect));
  };
  const prior = async (effect: string) => {
    try {
      return await readFile(path(effect), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const reserve = async (effect: string, value = identity) => {
    await mkdir(root, { recursive: true, mode: 0o700 });
    try {
      await writeFile(path(effect), value, { flag: "wx", mode: 0o600, flush: true });
    } catch {
      throw new Error("Publication already started or its receipt is unavailable. Reconcile the branch before retrying.");
    }
  };
  // A completed PR is evidence for a new generation only if the same forge
  // lookup positively identified that PR as closed on an older head. Never
  // erase an uncertain write to free the branch for another publisher.
  const generation = async (closed: Set<number>) => {
    let suffix = "";
    for (;;) {
      const delivered = await prior("delivered" + suffix);
      const [owner, number] = delivered?.split(":") ?? [];
      if (!number || !closed.delete(Number(number))) return suffix;
      if (!owner || owner !== await prior("create" + suffix)) throw new Error("Cannot verify the previous publication.");
      suffix = "-after-" + number;
    }
  };
  const deliver = async (
    suffix: string, publication: FactoryLaunchPublication,
    attach: () => Promise<void>, observe: PublisherPorts["observePublication"],
    beforeAttach?: () => Promise<unknown>,
  ) => {
    const value = identity + ":" + publication.prNumber;
    let compromised = false;
    // The create receipt exists before submission. Its heartbeat lock covers
    // the check and both downstream calls across owners, including restarts.
    const release = await lock(path("create" + suffix), {
      retries: 0, stale: 60_000, onCompromised: () => { compromised = true; },
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ELOCKED") throw new PendingPublication("Another owner is delivering this PR.");
      throw error;
    });
    const check = () => {
      if (compromised) throw new PendingPublication("Rechecking publication ownership.");
    };
    try {
      const delivered = await prior("delivered" + suffix);
      if (delivered === value) return;
      const attached = await prior("attached" + suffix);
      if (delivered) throw new Error("The recorded PR identity changed.");
      let original = publication;
      if (attached !== undefined) {
        const saved = JSON.parse(attached) as { value: string; publication: FactoryLaunchPublication };
        // Titles are mutable. Replay the exact original handoff on a lost
        // acknowledgment, after rechecking every field that identifies it.
        if (saved.value !== value || !isDeepStrictEqual(
          { ...saved.publication, prTitle: undefined }, { ...publication, prTitle: undefined },
        )) throw new Error("The recorded PR identity changed.");
        original = saved.publication;
      } else {
        await beforeAttach?.();
        check();
        await attach().catch(() => { throw new PendingPublication("Retrying attachment of the confirmed ready PR."); });
        check();
        await reserve("attached" + suffix, JSON.stringify({ value, publication }));
      }
      check();
      await observe(original).catch(() => { throw new PendingPublication("Retrying the confirmed ready PR handoff."); });
      check();
      await reserve("delivered" + suffix, value);
    } finally {
      await release().catch(() => undefined);
    }
  };
  const reserveRefresh = async () => {
    const effect = `rebase-${input.headOid}-${input.baseOid}`;
    await reserve(effect);
    return async () => {
      if (await prior(effect) === identity) await unlink(path(effect));
    };
  };
  return { identity, pushOwner, prior, reserve, cancelUnsent, reserveRefresh, generation, deliver };
}

async function publishFactoryLaunch(
  ports: PublisherPorts, input: FactoryLaunchInput, target: FactoryLaunchTarget, git: ThreadGitRunner,
): Promise<FactoryLaunchResult> {
  const review = reviewFor(input);
  const authority = factoryOpenPrAuthority(input.step);
  if (input.step.draft || input.openPrAuthority !== authority
    || (authority !== "auto_ready" && !(authority === "ask" && input.approved))) {
    return { status: "blocked", reason: `Approve one ready PR for ${input.headOid} against ${input.baseOid} in Factory.` };
  }
  const authorize = async () => {
    assertEligible(input);
    await ports.validateReview(input);
    await ports.validate(input);
    await target.authorize();
  };
  await authorize();
  await assertFactoryLaunchSignatures(target, git);
  const receipts = publicationReceipts(ports.evidenceDir, target, input);
  const lookup = () => findFactoryLaunchPull(target, ports.requestGithub);
  const remote = () => readFactoryLaunchRemote(target, git);
  const head = await remote();
  const closed = new Set<number>();
  let pull = await findFactoryLaunchPull(target, ports.requestGithub, closed);
  const suffix = await receipts.generation(closed);
  const pushKey = `push-${input.headOid}`;
  const pushOwner = await receipts.prior(pushKey);
  // A changed base can invalidate the claim after a successful push. The
  // same thread may adopt that exact remote commit with fresh evidence.
  // Only the original claim may recover a dispatched PR request below.
  if (pushOwner !== undefined && (pushOwner !== receipts.pushOwner || head !== input.headOid)) {
    throw new Error("A different publication owns this push. Reconcile its claim before opening a PR.");
  }
  const prior = await receipts.prior("create" + suffix);
  if (pull) {
    if (!input.resume || head !== input.headOid || prior !== receipts.identity) {
      throw new Error("This branch already has a PR. Reconcile it before any further publication.");
    }
  } else {
    if (prior !== undefined) throw new Error("A previous PR request is unconfirmed. Check the forge before retrying.");
    const description = await factoryLaunchDescription(input, git);
    if (head !== input.headOid) {
      let dispatched = false;
      await pushFactoryLaunchHead({
        ...target, expectedRemoteOid: head,
        authorize: async () => {
          if (await lookup() || await remote() !== head) throw new Error("PR or remote branch changed before pushing.");
          await authorize();
          await receipts.reserve(pushKey, receipts.pushOwner);
          dispatched = true;
        },
      }, git).catch((error: unknown) => {
        if (!dispatched) throw error;
        throw new PendingPublication("Confirming the remote push before opening the PR.");
      });
    }
    if (await lookup()) throw new Error("A PR appeared for this branch. Refresh Factory.");
    let dispatched = false;
    pull = await createFactoryLaunchPull(target, ports.requestGithub, description, async () => {
      await authorize();
      if (await remote() !== input.headOid) throw new Error("The remote no longer contains the verified commit.");
      await target.authorize();
      await receipts.reserve("create" + suffix);
      dispatched = true;
    }).catch((error: unknown) => {
      if (!dispatched) throw error;
      throw new PendingPublication("Confirming the PR result with GitHub.");
    });
  }
  const publication = {
    ...pull, projectKey: input.ownerProjectKey, repository: `${target.origin.owner}/${target.origin.repo}`,
    threadRef: input.item.threadRef, threadBackend: input.backend, threadId: input.threadId,
    headOid: input.headOid, baseOid: input.baseOid, reviewedHeadOid: review.reviewedHeadOid,
  };
  try {
    await receipts.deliver(suffix, publication,
      () => ports.attach(input, publication.prUrl), (original) => ports.observePublication(original));
  } catch (error) {
    if (prior !== undefined) throw error;
    throw new PendingPublication(`Confirming the handoff for ${pull.prUrl}.`);
  }
  const result = {
    ...completed(input, `Ready PR #${pull.prNumber} • ${pull.prUrl}`),
    prNumber: pull.prNumber,
    prUrl: pull.prUrl,
  };
  return result;
}

// Preserve the scheduler claim. Its next sweep reads actual remote state before
// doing anything else. A missing result is never a license to retry the write.
class PendingPublication extends Error {}

type Completion = Extract<FactoryLaunchResult, { status: "completed" }> & { prNumber?: number; prUrl?: string };

// A stale scheduler claim no longer grants access to the project or forge.
// Consult only the original completion. A missing or torn file proves nothing.
function claimReceipt(dir: string, input: FactoryLaunchInput) {
  const running = input.item.run?.running;
  const claim = running?.claim ?? input;
  const key = createHash("sha256").update(JSON.stringify([
    input.backend, input.threadId, input.ownerProjectKey, input.step.id, input.step.kind,
    claim.claimId, claim.projectKey, claim.worktreePath, claim.branch, claim.baseBranch,
    claim.headOid, claim.baseOid, claim.policyKey, "planDigest" in claim ? claim.planDigest : undefined, Boolean(claim.approved),
  ])).digest("hex");
  const root = join(dir, "publication");
  const path = join(root, key + ".settled");
  const pending: FactoryLaunchResult = { status: "running", detail: "Waiting for confirmation of the original publication claim." };
  const read = async (): Promise<FactoryLaunchResult> => {
    try {
      const saved = JSON.parse(await readFile(path, "utf8")) as { key: string; result: Completion };
      const { result } = saved;
      if (saved.key !== key || result.status !== "completed" || result.evidence.stepId !== input.step.id
        || result.evidence.policyKey !== claim.policyKey || !result.evidence.headOid || !result.evidence.baseOid
        || (input.step.kind === "open_pr" && (!result.prNumber || !result.prUrl
          || result.evidence.headOid !== claim.headOid || result.evidence.baseOid !== claim.baseOid))) return pending;
      return result;
    } catch {
      return pending;
    }
  };
  return {
    reconcile: async () => input.resume && running?.claim?.claimId === input.claimId && running.stepId === input.step.id
      ? read() : pending,
    settle: async (result: FactoryLaunchResult): Promise<FactoryLaunchResult> => {
      if (result.status !== "completed") return result;
      try {
        await mkdir(root, { recursive: true, mode: 0o700 });
        await writeFile(path, JSON.stringify({ key, result }), { flag: "wx", mode: 0o600, flush: true });
        return result;
      } catch {
        return read();
      }
    },
  };
}

export function createFactoryLaunchPublisher(ports: PublisherPorts) {
  const git = ports.git ?? defaultThreadGitRunner;
  const active = new Map<string, Promise<FactoryLaunchResult>>();
  async function execute(input: FactoryLaunchInput): Promise<FactoryLaunchResult> {
    try {
      assertEligible(input);
      await input.authorize();
      const { assertForge, ...origin } = await ports.resolveOrigin(input);
      const target = {
        ...input, origin, remote: origin.remoteName ?? "origin",
        authorize: async () => {
          await input.authorize();
          assertForge?.();
        },
      };
      if (input.step.kind === "open_pr") return await publishFactoryLaunch(ports, input, target, git);
      if (input.step.kind !== "rebase") throw new Error("Expected a refresh or publication step.");
      const claim = input.item.run?.running?.claim;
      if (input.resume && claim?.claimId === input.claimId && (claim.headOid !== input.headOid || claim.baseOid !== input.baseOid)) {
        return completed(input, "Branch or base changed during refresh. Repeat investigation, review and checks.");
      }
      reviewFor(input);
      await ports.validateReview(input);
      if (await findFactoryLaunchPull(target, ports.requestGithub)) throw new Error("This branch already has a PR.");
      const { headOid, baseOid } = await refreshFactoryLaunchBase(target, git, async () => {
        await ports.validateReview(input);
        if (await findFactoryLaunchPull(target, ports.requestGithub)) throw new Error("A PR appeared before the local rebase.");
        await input.authorize();
        return publicationReceipts(ports.evidenceDir, target, input).reserveRefresh();
      });
      const changed = headOid !== input.headOid || baseOid !== input.baseOid;
      return completed(input, changed ? "Branch or base changed. Compare paid evidence and verify the new range." : "Base refreshed.", headOid, baseOid);
    } catch (error) {
      if (error instanceof PendingPublication) return { status: "running", detail: error.message };
      return { status: "blocked", reason: error instanceof Error ? error.message : "Cannot verify publication. Refresh Factory." };
    }
  }
  return {
    advance(input: FactoryLaunchInput) {
      const receipt = claimReceipt(ports.evidenceDir, input);
      if ("reconcileOnly" in input && input.reconcileOnly === true) return receipt.reconcile();
      const key = JSON.stringify([input.claimId, input.backend, input.threadId, input.ownerProjectKey, input.step.id,
        input.branch, input.headOid, input.baseBranch, input.baseOid, input.policyKey, input.approved]);
      const pending = active.get(key);
      if (pending) return pending;
      const next = execute(input).then(receipt.settle).finally(() => active.delete(key));
      active.set(key, next);
      return next;
    },
  };
}
