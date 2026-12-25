import { branchRef, isOid, type StackGit } from "@pwragent/owner-core/stacks/engine/git";
import type { GhStack } from "@pwragent/shared/stacks/catalog";
import type { ForgeCiClient } from "../pr-status/forge-ci-client";
import { createScopedSshResolver, parseGitHubRemote, resolveForgeRemoteUrl } from "../pr-status/git-remote";
import { ForgeReadError, type ForgeRepository } from "../pr-status/forge-tool-contract";
import type { GithubStackPull } from "./github-stack-evidence";

type Pull = GithubStackPull;
type ReadGithub = ForgeCiClient["requestGithub"];

export type StackPublishTarget = {
  remoteHead: string;
  merged?: { number: number; head: string; commit: string };
  parentHead?: string;
  retarget(): Promise<void>;
  verifyPublished?(head: string): Promise<string>;
};

export type ReadStackPublishTarget = (
  stack: GhStack, index: number, number: number, observedParent?: number, expectedHead?: string,
) => Promise<StackPublishTarget>;

export async function readGithubStackPublishHead(
  repository: ForgeRepository, number: number, request: ReadGithub, signal?: AbortSignal,
): Promise<string> {
  const path = "repos/" + encodeURIComponent(repository.owner) + "/" + encodeURIComponent(repository.repo);
  const pr = await request(repository, { path: path + "/pulls/" + number }, signal) as Pull | undefined;
  const head = pr?.head?.sha;
  if (pr?.state !== "open" || !head || !isOid(head)) {
    throw new ForgeReadError("stale_plan", "The current open PR head could not be verified for approval.");
  }
  return head;
}

export async function stackPublishRemote(git: StackGit, repository: ForgeRepository,
  resolveSsh?: Parameters<typeof createScopedSshResolver>[0]): Promise<string> {
  const resolve = createScopedSshResolver(resolveSsh);
  const matches = async (url: string) => {
    if (/[\r\n]/.test(url)) return false;
    if (repository.provider === "gitlab") {
      const parsed = await resolveForgeRemoteUrl(url, resolve);
      return parsed?.host === repository.host.toLowerCase() && parsed.owner === repository.owner && parsed.repo === repository.repo;
    }
    const parsed = parseGitHubRemote(url);
    return parsed && `${parsed.host}/${parsed.owner}/${parsed.repo}`.toLowerCase()
      === `${repository.host}/${repository.owner}/${repository.repo}`.toLowerCase();
  };
  for (const remote of (await git.output(["remote"])).trim().split("\n")) {
    if (!/^[\w][\w.-]*$/.test(remote)) continue;
    const [fetchRaw, pushRaw] = await Promise.all([
      git.output(["remote", "get-url", "--all", remote]),
      git.output(["remote", "get-url", "--push", "--all", remote]),
    ]);
    const fetch = fetchRaw.trim();
    const push = pushRaw.trim();
    if (await matches(fetch) && await matches(push)) return remote;
  }
  throw new ForgeReadError("ambiguous_repository", "No single fetch and push destination matches the stack repository");
}

export async function readGithubStackPublishTarget(
  repository: ForgeRepository, stack: GhStack, index: number, number: number, request: ReadGithub, signal?: AbortSignal,
  observedParent?: number, expectedHead?: string,
) {
  const branch = stack.branches[index]!;
  const parent = stack.branches[index - 1];
  const path = `repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
  const repo = `${repository.owner}/${repository.repo}`.toLowerCase();
  const get = async (n: number) => await request(repository, { path: `${path}/pulls/${n}` }, signal) as Pull;
  const child = await get(number);
  if (child.state !== "open" || child.head?.ref !== branch.branch || child.head.repo?.full_name?.toLowerCase() !== repo
    || !child.head.sha || !isOid(child.head.sha)) {
    throw new Error(`#${number} no longer has an open pull request on ${branch.branch} in this repository`);
  }
  const remoteHead = child.head.sha;
  if (expectedHead && remoteHead !== expectedHead) {
    throw new ForgeReadError("stale_plan", "The pull request head changed before approval was used.");
  }
  const parentNumber = parent?.pullRequest?.number ?? observedParent;
  const parentPr = parentNumber === undefined ? undefined : await get(parentNumber);
  const merged = parentPr?.merged
    && parentPr.head?.ref === parent?.branch && parentPr.head?.repo?.full_name?.toLowerCase() === repo
    && parentPr.head?.sha && isOid(parentPr.head.sha)
    && parentPr.merge_commit_sha && isOid(parentPr.merge_commit_sha)
    ? { number: parentNumber!, head: parentPr.head.sha, commit: parentPr.merge_commit_sha }
    : undefined;
  if (child.base?.ref !== (parent?.branch ?? stack.trunk.branch) && !(merged && child.base?.ref === stack.trunk.branch)) {
    throw new Error(`#${number} changed base. Read the stack again before publishing`);
  }

  return {
    remoteHead, merged,
    parentHead: !merged ? parentPr?.head?.sha : undefined,
    async retarget() {
      if (!merged || child.base?.ref === stack.trunk.branch) return;
      signal?.throwIfAborted();
      const membership = await request(repository, { path: `${path}/stacks?pull_request=${number}` }, signal).catch((error: unknown) => {
        if (error instanceof ForgeReadError && error.code === "not_found" && !stack.id && !stack.number) return [];
        throw error;
      });
      if (!Array.isArray(membership)) throw new Error("GitHub stack membership could not be verified");
      if (membership.length) throw new Error(`Waiting for GitHub to retarget #${number} to ${stack.trunk.branch}`);
      const fresh = await get(number);
      if (fresh.state !== "open" || fresh.head?.sha !== remoteHead) throw new Error(`#${number} changed before retargeting`);
      if (fresh.base?.ref === stack.trunk.branch) return;
      if (fresh.base?.ref !== parent?.branch) throw new Error(`#${number} changed base before retargeting`);
      const updated = await request(repository, {
        path: `${path}/pulls/${number}`, method: "PATCH", body: { base: stack.trunk.branch },
      }, signal) as Pull;
      if (updated.state !== "open" || updated.base?.ref !== stack.trunk.branch || updated.head?.sha !== remoteHead) {
        throw new Error(`GitHub did not confirm the retarget of #${number}`);
      }
    },
  };
}

export async function readStackRemoteBranch(git: StackGit, remote: string, branch: string, fetch = false): Promise<string> {
  const ref = branchRef(branch);
  await git.checkRefFormat(ref);
  const output = await git.output(["ls-remote", "--refs", "--exit-code", "--", remote, ref]);
  const [tip, name] = output.trimEnd().split("\t");
  if (!isOid(tip) || name !== ref) throw new Error(`Could not verify remote branch ${branch}`);
  if (fetch) await git.output(["fetch", "--no-tags", "--no-write-fetch-head", "--", remote, tip]);
  return tip;
}

/** Deletion is deliberately left to the forge/operator. An integration that
 * cleans up a base must do so after this entire sequence succeeds. */
export async function completeStackPublication(retarget: () => Promise<void>, push: () => Promise<void>): Promise<void> {
  await retarget();
  await push();
}
