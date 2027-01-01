import { createHash } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FactoryLocalItem } from "@pwragent/shared/factory-workflow";
import type { ThreadGitRunner } from "./app-server/thread-git-actions";
import { confirmedPull, findFactoryLaunchPull } from "./factory-launch-forge";
import { assertFactoryLaunchSignatures, readFactoryLaunchRemote, type FactoryLaunchTarget } from "./factory-launch-git";
import { publicationReceipts, type FactoryLaunchPublicationPorts } from "./factory-launch-publish";
import { ForgeCreateRefused, ForgeReadError, type ForgeRepository } from "./pr-status/forge-tool-contract";

export function handbackIdentity(item: FactoryLocalItem) {
  return JSON.stringify([item.projectKey, item.ownerProjectKey, item.backend, item.threadId, item.threadRef,
    item.worktreePath, item.branch, item.headOid, item.baseBranch]);
}

// The publication receipt serializes creates across threads. This smaller
// index also suspends other automatic steps on the exact implementing head.
function pendingPath(directory: string, item: FactoryLocalItem) {
  const digest = createHash("sha256").update(handbackIdentity(item)).digest("hex");
  return join(directory, "publication", digest + ".operator");
}

export async function operatorPublicationPending(directory: string, item: FactoryLocalItem) {
  if (item.peer || item.workflowId !== "pr-late" || !item.branch || !item.headOid || !item.worktreePath) return false;
  try {
    await readFile(pendingPath(directory, item));
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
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

export function handbackMessage(item: FactoryLocalItem, draft: boolean) {
  const { run, headOid, policyKey, git } = item;
  const exact = (step: { headOid?: string; baseOid?: string; policyKey?: string }) =>
    step.headOid === headOid && step.baseOid === git.baseTipCommit && step.policyKey === policyKey;
  const states = item.plan.filter(entry => entry.phase === "pre_pr" && entry.step.kind !== "open_pr").map(({ step }) => {
    const state = run?.resumedGates.some(gate => gate.skipped && gate.stepId === step.id && exact(gate)) ? "skipped"
      : run?.failed?.stepId === step.id && exact(run.failed) ? "failed"
      : run?.done.some(done => done.stepId === step.id && exact(done)) ? "passed" : "no receipt";
    return step.label + " · " + state;
  });
  return "Open one " + (draft ? "draft" : "ready") + " PR from " + item.branch + " at " + headOid
    + " into " + item.baseBranch + " (currently " + git.baseTipCommit?.slice(0, 10) + ")? "
    + "This ends pre-PR automation for this branch. No steps are marked passed. " + states.join(", ");
}

/** The approval lives on the call stack. Only the branch fence and delivery survive a restart. */
export async function publishOperatorPullRequest(input: OperatorPublication, preview = false, reconcileOnly = false) {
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
    ...target, backend, threadId, ownerProjectKey: item.projectKey,
    // This operator receipt attests only to publication of the source commit.
    // The base branch may advance and no workflow completion is implied.
    baseOid: "", policyKey: "",
    claimId: draft ? "operator-draft" : "operator-ready",
  });
  const verify = async () => {
    const check = await input.authorize();
    if (await readFactoryLaunchRemote(target, git, true) !== headOid) {
      throw new ForgeReadError("stale_plan", "Push the exact approved commit and request confirmation again.");
    }
    check();
    return check;
  };
  // Read outside the forge write slot. A nested request could wait for its own slot.
  const closed = new Set<number>();
  let pull = await findFactoryLaunchPull(target, request, closed, draft, true);
  const suffix = await receipts.generation(closed);
  const effect = "create" + suffix;
  const prior = await receipts.prior(effect);
  const uncertain = () => new ForgeReadError("cancelled",
    "PR unconfirmed. Check GitHub for this branch. A new confirmation can reconcile the existing PR but cannot resend the request.");
  if (reconcileOnly && !pull) throw uncertain();
  if (prior && !pull) throw uncertain();
  if (pull && prior !== receipts.identity) throw new ForgeReadError("forbidden", "A PR already exists for this branch. Refresh Factory.");
  if (!pull) {
    await verify();
    await assertFactoryLaunchSignatures(target, git);
  }
  const reconcile = Boolean(pull);
  if (preview) return { reconcile };
  const pending = pendingPath(input.directory, item);
  let result: unknown;
  if (!pull) {
    let reserved = false;
    let dispatched = false;
    let indexed = false;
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
        await writeFile(pending, receipts.identity, { flag: "wx", mode: 0o600, flush: true });
        indexed = true;
        return () => {
          // Called only at the transport boundary, after any CLI discovery.
          check();
          dispatched = true;
        };
      });
    } catch (error) {
      if (!reserved) throw error;
      if (!dispatched || error instanceof ForgeCreateRefused) {
        if (indexed) await unlink(pending);
        await receipts.cancelUnsent(effect);
        throw error;
      }
      // A lost acknowledgement is read-only from here on.
    }
    if (!reserved) throw uncertain();
    // The normal tool returns the exact PR after reading it by number.
    // A list lookup may still lag that read on a busy repository.
    const pr = (result as { pullRequest?: {
      number?: number; url?: string; state?: string; draft?: boolean; title?: string;
      head?: { ref?: string; sha?: string; repository?: string }; base?: { ref?: string; sha?: string };
    } } | undefined)?.pullRequest;
    if (pr?.head && pr.base) {
      pull = confirmedPull(target, {
        ...pr, html_url: pr.url, head: { ...pr.head, repo: { full_name: pr.head.repository } },
        base: { ...pr.base, repo: { full_name: origin.owner + "/" + origin.repo } },
      }, draft, true);
    } else {
      pull = await findFactoryLaunchPull(target, request, undefined, draft, true).catch(() => undefined);
    }
    if (!pull) throw uncertain();
  }
  const publication = {
    ...pull, projectKey: item.projectKey, repository: origin.owner + "/" + origin.repo,
    threadRef: item.threadRef, threadBackend: backend, threadId, headOid, baseOid,
  };
  // Attachment moves this branch out of pre-PR. Never mint an automatic review,
  // verification, merge or publication approval for an operator's handback.
  // A fresh reconciliation must still belong to this checkout after the
  // approval wait. A create already sent can finish even after its turn ends.
  await receipts.deliver(suffix, publication, () => input.attach(publication.prUrl), async () => {},
    reconcile ? verify : undefined);
  await unlink(pending).catch(() => undefined);
  return { ...(result ?? {}), backend, threadId, attachedToThread: true, url: publication.prUrl, number: publication.prNumber,
    factory: { headOid, reconciled: !result, status: "operator_published" } };
}
