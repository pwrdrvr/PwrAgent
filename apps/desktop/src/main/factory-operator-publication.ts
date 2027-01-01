import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import type { ThreadGitRunner } from "./app-server/thread-git-actions";
import { findFactoryLaunchPull } from "./factory-launch-forge";
import { assertFactoryLaunchSignatures, readFactoryLaunchRemote, type FactoryLaunchTarget } from "./factory-launch-git";
import { publicationReceipts, type FactoryLaunchPublicationPorts } from "./factory-launch-publish";
import { ForgeReadError, type ForgeRepository } from "./pr-status/forge-tool-contract";

export function handbackIdentity(item: FactoryLocalItem) {
  return JSON.stringify([item.projectKey, item.ownerProjectKey, item.backend, item.threadId, item.threadRef,
    item.worktreePath, item.branch, item.headOid, item.baseBranch, item.git.baseTipCommit, item.policyKey]);
}

type Admission = (repository: ForgeRepository, head: string) => Promise<() => void>;

export interface OperatorPublication {
  directory: string;
  item: FactoryLocalItem;
  origin: FactoryLaunchTarget["origin"] & { remoteName?: string };
  draft: boolean;
  git: ThreadGitRunner;
  request: FactoryLaunchPublicationPorts["requestGithub"];
  authorize(): Promise<() => void>;
  execute(prepare: Admission): Promise<unknown>;
  attach(url: string): Promise<void>;
}

/** The approval lives on the call stack. Only the branch fence and delivery survive a restart. */
export async function publishOperatorPullRequest(input: OperatorPublication) {
  const { item, origin, draft, git, request } = input;
  const { branch, headOid, worktreePath, policyKey, baseBranch, backend, threadId } = item;
  const baseOid = item.git.baseTipCommit;
  if (!branch || !headOid || !worktreePath || !policyKey || !baseOid || origin.host !== "github.com") {
    throw new ForgeReadError("cancelled", "Refresh the PR Late branch and its GitHub remote.");
  }
  const target = {
    branch, headOid, worktreePath, baseBranch, baseOid, origin, remote: origin.remoteName ?? "origin",
    authorize: async () => (await input.authorize())(),
  };
  const receipts = publicationReceipts(input.directory, target, {
    ...target, backend, threadId, policyKey, ownerProjectKey: item.projectKey,
    claimId: draft ? "operator-draft" : "operator-ready",
  });
  const verify = async () => {
    const check = await input.authorize();
    if (await readFactoryLaunchRemote(target, git) !== headOid) {
      throw new ForgeReadError("stale_plan", "Push the exact approved commit and request confirmation again.");
    }
    check();
    return check;
  };
  await verify();
  await assertFactoryLaunchSignatures(target, git);
  // Read outside the forge write slot. A nested request could wait for its own slot.
  const closed = new Set<number>();
  let pull = await findFactoryLaunchPull(target, request, closed, draft);
  const suffix = await receipts.generation(closed);
  const effect = "create" + suffix;
  const prior = await receipts.prior(effect);
  const uncertain = () => new ForgeReadError("cancelled",
    "PR unconfirmed. Check GitHub for this branch. A new confirmation can reconcile the existing PR but cannot resend the request.");
  if (prior && !pull) throw uncertain();
  if (pull && prior !== receipts.identity) throw new ForgeReadError("forbidden", "A PR already exists for this branch. Refresh Factory.");
  let result: unknown;
  if (!pull) {
    let reserved = false;
    try {
      result = await input.execute(async (repository, head) => {
        if (reserved || repository.provider !== "github" || repository.host !== origin.host
          || repository.owner.toLowerCase() !== origin.owner.toLowerCase()
          || repository.repo.toLowerCase() !== origin.repo.toLowerCase() || head !== branch) {
          throw new ForgeReadError("cancelled", "The GitHub publication target changed.");
        }
        const check = await verify();
        await receipts.reserve(effect);
        reserved = true;
        check();
        return check;
      });
    } catch (error) {
      if (!reserved) throw error;
      // A lost acknowledgement is read-only from here on.
    }
    if (!reserved) throw uncertain();
    pull = await findFactoryLaunchPull(target, request, undefined, draft).catch(() => undefined);
    if (!pull) throw uncertain();
  }
  const publication = {
    ...pull, projectKey: item.projectKey, repository: origin.owner + "/" + origin.repo,
    threadRef: item.threadRef, threadBackend: backend, threadId, headOid, baseOid,
  };
  await verify();
  // Attachment moves this branch out of pre-PR. Never mint an automatic review,
  // verification, merge or publication approval for an operator's handback.
  await receipts.deliver(suffix, publication, () => input.attach(publication.prUrl), async () => {});
  return { ...(result ?? {}), backend, threadId, url: publication.prUrl, number: publication.prNumber,
    factory: { headOid, reconciled: !result, status: "operator_published" } };
}
