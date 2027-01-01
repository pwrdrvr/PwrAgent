import type { PrSummary } from "../contracts/navigation";
import type { StackAutomationBlock, StackLayerHealth, StackUnsettledReason } from "./stack-automation";
import type { GhStack, GhStackBranch } from "./catalog";
import { pullRequestStackOrder } from "../pull-request-review";

export type StackPullRequest = {
  number: number;
  headRefName?: string;
  baseRefName?: string;
  headSha?: string;
  lifecycleState?: "open" | "merged" | "closed";
};

export type { StackLayerHealth } from "./stack-automation";

export type StackThread = {
  key: string;
  title: string;
  paths: readonly string[];
  attached: readonly number[];
  remote?: true;
};

export type StackWorktree = { path: string; branch: string };

export type StackLayerBinding =
  | { role: "layer" | "holder" | "remote"; thread: StackThread }
  | { role: "ambiguous" | "unbound" };

export type StackLayerPullRequest = Pick<PrSummary, "number" | "lifecycleState" | "title" | "url"
  | "headRefName" | "createdAt" | "state" | "checkState" | "checksStillRunning" | "reviewState"
  | "mergeState" | "mergeQueue" | "mergedAt">;

export type StackLayer = {
  branch: string;
  parent: string;
  /** The observed local branch tip, when this clone has the branch. */
  localHead?: string;
  /** When a merged historical parent has been replaced by the stack trunk. */
  activeBase?: string;
  health: StackLayerHealth;
  heldBy?: StackAutomationBlock;
  unsettled?: StackUnsettledReason;
  pullRequest?: Pick<StackLayerPullRequest, "number"> & Partial<StackLayerPullRequest>;
  thread?: Pick<StackThread, "key" | "title">;
  role: StackLayerBinding["role"];
};

export type StackSummary = {
  key: string;
  name: string;
  repository: string;
  inferred: boolean;
  trunk: string;
  /**
   * The stack's number on GitHub, when the stack exists there (made on
   * github.com or with `gh stack`). GitHub merges a layer of it together with
   * every open layer below.
   */
  githubStack?: number;
  /** A local operation journal holds this stack's clone. */
  journalHeld?: true;
  layers: StackLayer[];
};

export type ThreadStackMembership = {
  stack: StackSummary;
  /** One-based position, bottom first. */
  position: number;
};

export const MAX_COMPACT_STACK_MEMBERSHIPS = 8;
/**
 * The most open layers below a PR that a card lists and a merge may name.
 * Past it the card offers no stack merge and the merge guard refuses, which
 * keeps each row's membership small in a stack of hundreds.
 */
export const MAX_GITHUB_STACK_OPEN_BELOW = 64;

/**
 * How long a stack's detail stays current without a new read. The owner
 * answers a detail read from its newest stack projection for this long, and
 * a viewer draws its copy for this long without asking.
 */
export const STACK_DETAIL_REUSE_MS = 15_000;

export type CompactStackMembership = {
  key: string;
  name: string;
  inferred: boolean;
  position: number;
  count: number;
  repository?: string;
  number?: number;
  health: StackLayerHealth;
  heldBy?: StackAutomationBlock;
  unsettled?: StackUnsettledReason;
  detailRevision?: string;
  threadKey?: string;
  parentThreadKey?: string;
  parentMerged?: boolean;
  trunk?: string;
  hasOpenPr?: boolean;
  basePr?: Pick<StackLayerPullRequest, "number" | "lifecycleState" | "checkState" | "mergeState"> & { branch?: string };
  /** The stack's number on GitHub, when the stack exists there. Absent from older owners. */
  githubStack?: number;
  /**
   * In a GitHub stack, the open PRs below this layer, bottom first. GitHub's
   * merge of this layer lands them too. Absent when none are open or unknown.
   */
  openBelow?: number[];
};

export type SelectedStackLayer = {
  stackKey: string;
  /** The first layer carries the stack header. */
  stack?: Omit<StackSummary, "layers">;
  position: number;
  layer: StackLayer;
};

export function compactStackMembership(
  stack: StackSummary,
  position: number,
  hasOpenPr = stack.layers.some((layer) => layer.pullRequest?.lifecycleState === "open"),
): CompactStackMembership | undefined {
  return buildStackMembership(stack, position, hasOpenPr, stack.githubStack === undefined ? [] :
    stack.layers.slice(0, position - 1).flatMap((layer) =>
      layer.pullRequest?.lifecycleState === "open" ? [layer.pullRequest.number] : []));
}

/** Compute lower-layer merge information once for all rows of this stack. */
export function indexStackMembershipsByPosition(stack: StackSummary): CompactStackMembership[] {
  const hasOpenPr = stack.layers.some((layer) => layer.pullRequest?.lifecycleState === "open");
  const open: number[] = [];
  return stack.layers.map((layer, index) => {
    const member = buildStackMembership(stack, index + 1, hasOpenPr, open)!;
    if (stack.githubStack !== undefined && open.length <= MAX_GITHUB_STACK_OPEN_BELOW
      && layer.pullRequest?.lifecycleState === "open") open.push(layer.pullRequest.number);
    return member;
  });
}

function buildStackMembership(
  stack: StackSummary, position: number, hasOpenPr: boolean, openBelow: readonly number[],
): CompactStackMembership | undefined {
  const layer = stack.layers[position - 1];
  if (!layer) return undefined;
  const parent = stack.layers[position - 2];
  const base = parent?.pullRequest;
  return {
    key: stack.key,
    name: stack.name.slice(0, 160),
    inferred: stack.inferred,
    position,
    count: stack.layers.length,
    repository: stack.repository,
    trunk: stack.trunk.slice(0, 160),
    hasOpenPr,
    ...(base && layer.activeBase !== stack.trunk ? { basePr: {
      ...(parent.branch.length <= 1024 ? { branch: parent.branch } : {}),
      number: base.number, lifecycleState: base.lifecycleState, checkState: base.checkState, mergeState: base.mergeState,
    } } : {}),
    ...(layer.pullRequest ? { number: layer.pullRequest.number } : {}),
    health: layer.health,
    ...(layer.heldBy ? { heldBy: layer.heldBy } : {}),
    ...(layer.unsettled ? { unsettled: layer.unsettled } : {}),
    ...(layer.thread && layer.thread.key.length <= 512 ? { threadKey: layer.thread.key } : {}),
    ...(parent?.thread && parent.thread.key.length <= 512 ? { parentThreadKey: parent.thread.key } : {}),
    ...(parent?.pullRequest?.lifecycleState === "merged" ? { parentMerged: true } : {}),
    ...(stack.githubStack !== undefined ? { githubStack: stack.githubStack } : {}),
    ...(openBelow.length && openBelow.length <= MAX_GITHUB_STACK_OPEN_BELOW ? { openBelow: [...openBelow] } : {}),
  };
}

/** Older peers still send full stack data in their rows. */
export function readCompactStackMemberships(thread: {
  stackMemberships?: CompactStackMembership[];
  stacks?: ThreadStackMembership[];
}): CompactStackMembership[] {
  return thread.stackMemberships ?? thread.stacks?.flatMap(({ stack, position }) =>
    compactStackMembership(stack, position) ?? []) ?? [];
}

export function stackLayerBinding(input: {
  branch: string;
  pullRequest?: number;
  worktrees: readonly StackWorktree[];
  threads: readonly StackThread[];
  lead?: StackThread;
}): StackLayerBinding {
  return indexStackLayerBindings(input.worktrees, input.threads)(input.branch, input.pullRequest, input.lead);
}

/** Each branch and PR is looked up once per layer, regardless of clone size. */
export function indexStackLayerBindings(worktrees: readonly StackWorktree[], threads: readonly StackThread[]) {
  const paths = new Map<string, Set<string>>();
  const byPath = new Map<string, StackThread[]>();
  const byPr = new Map<number, StackThread[]>();
  for (const tree of worktrees) {
    const entries = paths.get(tree.branch) ?? new Set<string>();
    entries.add(tree.path);
    paths.set(tree.branch, entries);
  }
  function index<K>(map: Map<K, StackThread[]>, keys: readonly K[], thread: StackThread) {
    for (const key of new Set(keys)) {
      const entries = map.get(key) ?? [];
      entries.push(thread);
      map.set(key, entries);
    }
  }
  for (const thread of threads) {
    index(byPath, thread.paths, thread);
    index(byPr, thread.attached, thread);
  }
  return (branch: string, pullRequest?: number, lead?: StackThread): StackLayerBinding => {
    const checkouts = paths.get(branch);
    if (checkouts && checkouts.size > 1) return { role: "ambiguous" };
    const attached = pullRequest === undefined ? undefined : byPr.get(pullRequest);
    const checkedOut = checkouts && byPath.get(checkouts.values().next().value!);
    if ((checkedOut?.length ?? 0) > 1 || (attached?.length ?? 0) > 1) return { role: "ambiguous" };
    const thread = checkouts ? checkedOut?.[0] : attached?.[0] ?? lead;
    if (!thread) return { role: "unbound" };
    return { role: thread.remote ? "remote" : checkouts ? "layer" : "holder", thread };
  };
}

export function stackLayerHealth(input: {
  parent: GhStackBranch;
  branch: GhStackBranch;
  pr?: StackPullRequest;
  parentPr?: StackPullRequest;
  localHead?: string;
  parentTip?: string;
  remoteHead?: string;
  baseIsAncestor?: boolean;
  remoteIsAncestor?: boolean;
  parentIntegrated?: boolean;
  ambiguous?: boolean;
  held?: boolean;
}): StackLayerHealth {
  const { branch, localHead, parent, parentPr, parentTip, pr, remoteHead } = input;
  if (input.ambiguous) return "ambiguous";
  if (input.held) return "held";
  if (pr?.baseRefName && pr.baseRefName !== parent.branch) return "drift";
  if (remoteHead && remoteHead !== branch.head && remoteHead !== pr?.headSha && input.remoteIsAncestor === false) return "remote_ahead";
  if (parentPr ? parentPr.lifecycleState === "merged" : parent.pullRequest?.merged || input.parentIntegrated) return "parent_merged";
  if (branch.base && parentTip && (branch.base !== parentTip || input.baseIsAncestor === false)) return "needs_restack";
  if (localHead && pr?.headSha && localHead !== pr.headSha) return "needs_push";
  return branch.base && branch.base === parentTip && input.baseIsAncestor ? "in_sync" : "unknown";
}

export function isStaleStackLayer(health: StackLayerHealth): boolean {
  return health === "needs_restack" || health === "parent_merged" || health === "drift" || health === "remote_ahead";
}

/** Extract independent chains. PRs sharing only a trunk are separate components. */
export function inferPullRequestStacks<T extends StackPullRequest>(
  pullRequests: readonly T[],
  catalogBranches: ReadonlySet<string>,
): T[][] {
  const open = pullRequests.filter((pr) => pr.lifecycleState === "open" && pr.headRefName && pr.baseRefName);
  const byHead = new Map<string, T[]>();
  const byBase = new Map<string, T[]>();
  for (const pr of open) {
    for (const [index, ref] of [[byHead, pr.headRefName!], [byBase, pr.baseRefName!]] as const) {
      const entries = index.get(ref) ?? [];
      entries.push(pr);
      index.set(ref, entries);
    }
  }
  const remaining = new Set(open);
  const chains: T[][] = [];
  for (const seed of remaining) {
    const component = [seed];
    remaining.delete(seed);
    for (const pr of component) {
      for (const neighbor of [
        ...(byHead.get(pr.headRefName!) ?? []),
        ...(byHead.get(pr.baseRefName!) ?? []),
        ...(byBase.get(pr.headRefName!) ?? []),
      ]) {
        if (remaining.delete(neighbor)) component.push(neighbor);
      }
    }
    if (component.some((pr) => catalogBranches.has(pr.headRefName!) || catalogBranches.has(pr.baseRefName!))) continue;
    const chain = pullRequestStackOrder(component, (pr) => pr);
    if (chain) chains.push(chain);
  }
  return chains.sort((a, b) => a[0]!.number - b[0]!.number);
}

export function catalogMergeBlock(
  stack: GhStack,
  position: number,
  forgeBase: string | undefined,
  merged: ReadonlySet<number>,
): string | undefined {
  if (forgeBase !== stack.trunk.branch) return `The pull request must target stack trunk ${stack.trunk.branch} before it can merge.`;
  const pending = stack.branches.slice(0, position).find((branch) =>
    !branch.pullRequest || !merged.has(branch.pullRequest.number));
  if (pending) {
    const label = pending.pullRequest ? `#${pending.pullRequest.number} (${pending.branch})` : pending.branch;
    return `Wait for stack layer ${label} to merge before merging this pull request.`;
  }
}
