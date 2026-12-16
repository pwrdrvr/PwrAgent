import { isOid } from "@pwragent/owner-core/stacks/engine/git";
import { isSafeRefName, type StackLinkEvidence } from "../pr-status/forge-pr-tool-contract";
import { payloadObject, positive } from "../pr-status/forge-pr-tool-shared";
import { ForgeReadError, type ForgeRepository } from "../pr-status/forge-tool-contract";
import type { GitLabPrFetcher } from "../pr-status/gitlab-pr-fetcher";
import type { ReadStackPublishTarget, StackPublishTarget } from "./forge-stack-publish";

type MergeRequest = {
  number: number;
  project: number;
  state: "open" | "merged";
  branch: string;
  base: string;
  head: string;
  integration: string;
  labels: string[];
};

function stale(message: string): never {
  throw new ForgeReadError("stale_plan", message);
}

function parseMergeRequest(value: unknown, number: number): MergeRequest {
  const mr = payloadObject(value, "GitLab");
  const project = positive(mr.target_project_id, "target project ID");
  if (mr.iid !== number || mr.source_project_id !== project || (mr.project_id !== undefined && mr.project_id !== project)) {
    throw new ForgeReadError("unsupported_operation", `Stack publishing requires merge request !${number} to use branches in the selected GitLab project.`);
  }
  const { source_branch: branch, target_branch: base } = mr;
  const diffRefs = mr.diff_refs && typeof mr.diff_refs === "object" ? mr.diff_refs as { head_sha?: unknown } : undefined;
  const head = mr.sha ?? diffRefs?.head_sha;
  const state = mr.state === "opened" || mr.state === "reopened" ? "open" : mr.state;
  if ((state !== "open" && state !== "merged") || typeof branch !== "string" || !isSafeRefName(branch)
    || typeof base !== "string" || !isSafeRefName(base) || typeof head !== "string" || !isOid(head)) {
    return stale(`GitLab merge request !${number} no longer has a verifiable head and target.`);
  }
  const integration = mr.merge_commit_sha ?? mr.squash_commit_sha ?? head;
  if (typeof integration !== "string" || !isOid(integration)) return stale(`Could not verify the merge commit of !${number}.`);
  const labels = Array.isArray(mr.labels) ? mr.labels.filter((label): label is string => typeof label === "string") : [];
  return { number, project, state, branch, base, head, integration, labels };
}

type GitLabStackAccess = Pick<GitLabPrFetcher, "readApi" | "writeApi">;

export class GitLabStackPublisher {
  private readonly project: string;

  constructor(private readonly repository: ForgeRepository, private readonly gitlab: GitLabStackAccess,
    private readonly signal?: AbortSignal, private readonly assertWritable?: (mr: Pick<MergeRequest, "number" | "labels">) => void) {
    this.project = `projects/${encodeURIComponent(`${repository.owner}/${repository.repo}`)}`;
  }

  async read(number: number): Promise<MergeRequest> {
    const mr = parseMergeRequest(await this.gitlab.readApi(this.repository.host, this.route(number), this.signal), number);
    this.assertWritable?.(mr);
    return mr;
  }

  async readLink(child: MergeRequest, parentNumber: number): Promise<StackLinkEvidence> {
    const [parent, rawProject] = await Promise.all([
      this.read(parentNumber), this.gitlab.readApi(this.repository.host, this.project, this.signal),
    ]);
    const project = payloadObject(rawProject, "GitLab");
    const trunk = project.default_branch;
    if (project.id !== child.project || parent.project !== child.project || typeof trunk !== "string" || !isSafeRefName(trunk)) {
      return stale("Could not verify the GitLab project's default branch and both merge requests.");
    }
    if (child.state !== "open" || parent.state !== "open" || child.branch === parent.branch
      || child.branch === trunk || parent.branch === trunk || (child.base !== trunk && child.base !== parent.branch)) {
      throw new ForgeReadError("invalid_arguments", `Choose two open merge requests: the upper MR must target ${trunk} or the lower MR's source branch.`);
    }
    return { trunk, childBranch: child.branch, childBase: child.base, parentBranch: parent.branch,
      parentBase: parent.base, parentHead: parent.head };
  }

  target(link?: StackLinkEvidence): ReadStackPublishTarget {
    return async (stack, index, number, observedParent, expectedHead): Promise<StackPublishTarget> => {
      const branch = stack.branches[index];
      if (!branch) return stale("The GitLab layer is no longer tracked.");
      const trunk = stack.trunk.branch;
      const parentBranch = stack.branches[index - 1];
      const parentNumber = parentBranch?.pullRequest?.number ?? observedParent;
      if ((index !== 0 || link) && (!parentBranch || !parentNumber || parentNumber === number)) {
        return stale("This GitLab layer needs a tracked parent MR.");
      }
      const [child, parent] = await Promise.all([this.read(number), parentBranch && parentNumber ? this.read(parentNumber) : undefined]);
      const checkChild = (current: MergeRequest, head: string, bases: readonly string[]) => {
        if (current.state !== "open" || current.project !== child.project || current.branch !== branch.branch
          || current.head !== head || !bases.includes(current.base)) {
          return stale(`GitLab merge request !${number} changed during stack publication.`);
        }
      };
      const verifyPublished = async (head: string, base: string) => {
        const verified = await this.read(number);
        if (head !== child.head && verified.head === child.head && verified.base === base) {
          throw new ForgeReadError("unavailable", `The push completed, but GitLab has not reported the new head of !${number} yet. Read the MR before retrying.`);
        }
        checkChild(verified, head, [base]);
        return base;
      };
      if (!parent) {
        checkChild(child, expectedHead ?? child.head, [trunk]);
        return {
          remoteHead: child.head,
          retarget: async () => checkChild(await this.read(number), child.head, [trunk]),
          verifyPublished: async (head) => await verifyPublished(head, trunk),
        };
      }
      const merged = parent.state === "merged" && parent.base === trunk
        ? { number: parent.number, head: parent.head, commit: parent.integration } : undefined;
      const oldBase = link?.childBase ?? parent.branch;
      const newBase = merged ? trunk : parent.branch;
      const lowerBase = stack.branches[index - 2]?.branch ?? trunk;
      const lowerAtTrunk = parent.base === trunk && stack.branches.slice(0, index - 1).every((layer) => layer.pullRequest?.merged);
      if (child.state !== "open" || child.branch !== branch.branch || (expectedHead && child.head !== expectedHead)
        || parent.project !== child.project || parent.branch !== parentBranch?.branch || (parent.state === "merged" && !merged)
        || (!link && !merged && parent.base !== lowerBase && !lowerAtTrunk)
        || (link && (child.base !== link.childBase || parent.state !== "open" || parent.head !== link.parentHead || parent.base !== link.parentBase))
        || (child.base !== oldBase && child.base !== newBase)) {
        return stale(`GitLab stack evidence changed for !${number} or !${parent.number} before publication.`);
      }
      return {
        remoteHead: child.head,
        merged,
        parentHead: merged ? undefined : parent.head,
        retarget: async () => {
          const [fresh, lower] = await Promise.all([this.read(number), this.read(parent.number)]);
          checkChild(fresh, child.head, [oldBase, newBase]);
          if (lower.project !== parent.project || lower.state !== parent.state || lower.branch !== parent.branch
            || lower.base !== parent.base || lower.head !== parent.head || lower.integration !== parent.integration) {
            return stale(`GitLab parent merge request !${parent.number} changed before publication.`);
          }
          if (fresh.base !== newBase) {
            this.signal?.throwIfAborted();
            const updated = parseMergeRequest(await this.gitlab.writeApi(this.repository.host, this.route(number),
              "PUT", { target_branch: newBase }, this.signal), number);
            this.assertWritable?.(updated);
            checkChild(updated, child.head, [newBase]);
          }
        },
        verifyPublished: async (head) => await verifyPublished(head, newBase),
      };
    };
  }

  private route(number: number): string {
    return `${this.project}/merge_requests/${number}`;
  }
}
