import {
  buildPullRequestStatusKey,
  buildThreadIdentityKey,
  type NavigationThreadSummary,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import { selectLeadPullRequest } from "@pwragent/shared/pull-request-rollup";
import { describeStackAutomationBlock } from "@pwragent/shared/stacks/stack-automation";
import { compactStackMembership, readCompactStackMemberships, type CompactStackMembership, type StackLayer, type StackLayerHealth, type StackSummary } from "@pwragent/shared/stacks/stack-status";
import { federationTargetsEqual } from "../../lib/federated-thread-events";
import { prPhaseLabel, resolveLifecycleState } from "../pr-status/pr-chip-state";

export const stackRepository = (pr: PrSummary) => `${pr.provider}:${pr.org}/${pr.repo}`.toLowerCase();

export const stackPrIdentity = (pr: PrSummary) => `${stackRepository(pr)}#${pr.number}`;

type StackPullRequestSnapshot = NonNullable<StackLayer["pullRequest"]>;

function isStackMerge(snapshot: StackPullRequestSnapshot) {
  return (snapshot.lifecycleState ?? snapshot.state) === "merged";
}

/** Either snapshot for the same PR can confirm a merge first. */
export function reconcileStackMerge(pr: PrSummary, snapshot: StackPullRequestSnapshot | undefined): PrSummary {
  if (!snapshot || !isStackMerge(snapshot) || resolveLifecycleState(pr) === "merged") return pr;
  return { ...pr, state: "merged", lifecycleState: "merged", mergedAt: snapshot.mergedAt, mergeQueue: snapshot.mergeQueue };
}

export function stackMembershipForPr(thread: NavigationThreadSummary, pr: PrSummary) {
  const repository = stackRepository(pr);
  return readCompactStackMemberships(thread).find((layer) => layer.repository === repository && layer.number === pr.number);
}

export function stackHoldForPr(thread: NavigationThreadSummary, pr: PrSummary) {
  return resolveLifecycleState(pr) === "open" ? stackMembershipForPr(thread, pr)?.heldBy : undefined;
}

export type ThreadStackMembershipIndex = {
  forPr: (pr: PrSummary) => CompactStackMembership | undefined;
  holdForPr: (pr: PrSummary) => CompactStackMembership["heldBy"] | undefined;
  showsTag: (member: CompactStackMembership, pr: PrSummary) => boolean;
};

/**
 * Indexes a thread's compact stack memberships once in O(M) so multi-PR
 * surfaces avoid O(P * M) membership scans and O(P^2 * M) legacy open-stack
 * checks across every rendered PR chip.
 */
export function indexStackMemberships(thread: NavigationThreadSummary): ThreadStackMembershipIndex {
  const byPr = new Map<string, CompactStackMembership>();
  for (const member of readCompactStackMemberships(thread)) {
    if (!member.repository || !member.number) continue;
    const identity = `${member.repository}#${member.number}`;
    if (!byPr.has(identity)) byPr.set(identity, member);
  }
  let openStackKeys: Set<string> | undefined;
  const resolveOpenStackKeys = (): ReadonlySet<string> => {
    if (!openStackKeys) {
      openStackKeys = new Set();
      for (const candidate of thread.prs ?? []) {
        if (resolveLifecycleState(candidate) !== "open") continue;
        const member = byPr.get(stackPrIdentity(candidate));
        if (member) openStackKeys.add(member.key);
      }
    }
    return openStackKeys;
  };
  const forPr = (pr: PrSummary) => byPr.get(stackPrIdentity(pr));
  return {
    forPr,
    holdForPr: (pr) => (resolveLifecycleState(pr) === "open" ? forPr(pr)?.heldBy : undefined),
    showsTag: (member, pr) => {
      if (member.count < 2) return false;
      if (member.hasOpenPr !== undefined) return member.hasOpenPr;
      return resolveLifecycleState(pr) === "open" || resolveOpenStackKeys().has(member.key);
    },
  };
}

/**
 * Indexes held stack memberships once so multi-PR callers stay O(P + M)
 * instead of rescanning `readCompactStackMemberships` per PR.
 */
export function collectHeldStackPrKeys(
  thread?: NavigationThreadSummary,
  stacks?: readonly StackSummary[],
): ReadonlySet<string> | undefined {
  let held: Set<string> | undefined;
  if (thread) {
    for (const member of readCompactStackMemberships(thread)) {
      if (!member.heldBy || !member.repository || !member.number) continue;
      if (!held) held = new Set();
      held.add(`${member.repository}#${member.number}`);
    }
  }
  if (stacks) {
    for (const stack of stacks) {
      const repo = stack.repository.toLowerCase();
      for (const layer of stack.layers) {
        if (!layer.heldBy || !layer.pullRequest?.number) continue;
        if (!held) held = new Set();
        held.add(`${repo}#${layer.pullRequest.number}`);
      }
    }
  }
  return held;
}

export function resolveThreadLeadPr(
  thread: NavigationThreadSummary,
  heldPrKeys: ReadonlySet<string> | undefined = collectHeldStackPrKeys(thread),
): PrSummary | undefined {
  const attachedPrs = thread.prs ?? [];
  if (attachedPrs.length === 0) return undefined;
  const ownerLead = thread.stackLeadPrKey
    ? attachedPrs.find((pr) => buildPullRequestStatusKey(pr) === thread.stackLeadPrKey)
    : undefined;
  // A stale or older-peer stackLeadPrKey must not pick a terminal PR while an
  // open PR is attached.
  if (
    ownerLead
    && (resolveLifecycleState(ownerLead) === "open"
      || !attachedPrs.some((pr) => resolveLifecycleState(pr) === "open"))
  ) {
    return ownerLead;
  }
  return selectLeadPullRequest(
    attachedPrs,
    heldPrKeys
      ? (pr) => resolveLifecycleState(pr) === "open" && heldPrKeys.has(stackPrIdentity(pr))
      : undefined,
  );
}

export function showsStackTag(member: CompactStackMembership, pr: PrSummary, thread: NavigationThreadSummary) {
  if (member.count < 2) return false;
  if (member.hasOpenPr !== undefined) return member.hasOpenPr;
  // Older compact rows can still prove that a member of this stack is open.
  return resolveLifecycleState(pr) === "open" || thread.prs?.some((candidate) =>
    resolveLifecycleState(candidate) === "open" && stackMembershipForPr(thread, candidate)?.key === member.key);
}

export function stackThreadKey(thread: NavigationThreadSummary) {
  // Stack detail is produced by one owner. Its layer keys are local to it.
  return buildThreadIdentityKey(thread.source, thread.id);
}

/**
 * Finds a stack layer's thread among one navigation snapshot's threads: the
 * first with the layer's key on the owner's instance, as a scan of the list
 * would. Every stack drawn shows each of its layers' threads, so the threads
 * are indexed by key on first use, and a snapshot costs one pass over them
 * however many layers ask.
 */
export function createStackThreadFinder(
  threads: readonly NavigationThreadSummary[],
  keyOf: (thread: NavigationThreadSummary) => string = stackThreadKey,
) {
  let byKey: Map<string, NavigationThreadSummary[]> | undefined;
  return (owner: NavigationThreadSummary, key: string) => {
    if (!byKey) {
      byKey = new Map();
      for (const thread of threads) {
        const threadKey = keyOf(thread);
        const sameKey = byKey.get(threadKey);
        if (sameKey) sameKey.push(thread);
        else byKey.set(threadKey, [thread]);
      }
    }
    return byKey.get(key)?.find((thread) =>
      federationTargetsEqual(thread.federation?.ref.target, owner.federation?.ref.target));
  };
}

const healthLabels: Partial<Record<StackLayerHealth, string>> = {
  needs_restack: "needs restack",
  parent_merged: "parent merged · needs sync",
  needs_push: "needs push",
  remote_ahead: "remote has newer commits",
  base_unverified: "waiting for stack base evidence",
  drift: "moved outside the stack",
  held: "stack operation in progress",
};

export function stackHoldLabel(block: NonNullable<CompactStackMembership["heldBy"]>) {
  return describeStackAutomationBlock(block, " ").replace(/^Held by /, "held · ")
    .replace(/settlement unknown$/, "has yet to settle");
}

export function describeStackLayerHealth(
  layer: Pick<CompactStackMembership, "health" | "heldBy"> | undefined,
  pr: PrSummary | undefined,
) {
  if (!layer) {
    return { label: undefined, stale: false, warnOnTag: false };
  }
  const { health, heldBy } = layer;
  // A journaled operation can still block the next layer after this PR lands.
  if (pr && resolveLifecycleState(pr) === "merged") {
    const operationInProgress = health === "held";
    return { label: operationInProgress ? healthLabels.held : undefined, stale: false, warnOnTag: operationInProgress };
  }
  const stale = health === "needs_restack" || health === "parent_merged";
  return {
    label: heldBy ? `merge ${stackHoldLabel(heldBy)}` : healthLabels[health],
    stale,
    warnOnTag: Boolean(heldBy) || stale || health === "needs_push" || health === "base_unverified",
  };
}

export function knownPrStatus(label: string) {
  return label.split(" · ").filter((part) => part !== "status unknown").join(" · ");
}

export function stackLayerReadiness(pr: PrSummary | undefined, status: string | undefined, health: string | undefined) {
  if (!health) return status;
  const phase = pr && prPhaseLabel(pr);
  if (phase === "merged") return status;
  return phase === "draft" ? phase : undefined;
}

export type StackRollupGroup = {
  stack: CompactStackMembership;
  trunk: string;
  rows: { pr: PrSummary; member: CompactStackMembership }[];
};

export function groupStackRollup(
  ordered: readonly PrSummary[],
  thread: NavigationThreadSummary | undefined,
  details?: readonly StackSummary[],
): Array<PrSummary | StackRollupGroup> {
  if (!thread) return [...ordered];
  const memberships = new Map<string, CompactStackMembership>();
  const merges = new Map<string, StackPullRequestSnapshot>();
  for (const member of readCompactStackMemberships(thread)) {
    const identity = `${member.repository}#${member.number}`;
    if (!memberships.has(identity)) memberships.set(identity, member);
  }
  if (details) {
    const attached = new Set(ordered.map((pr) => `${stackRepository(pr)}#${pr.number}`));
    for (const stack of details) {
      const hasOpenPr = stack.layers.some((layer) => layer.pullRequest?.lifecycleState === "open");
      for (const [index, layer] of stack.layers.entries()) {
        const pr = layer.pullRequest;
        if (!pr) continue;
        const identity = `${stack.repository}#${pr.number}`;
        if (!attached.has(identity)) continue;
        const compact = memberships.get(identity);
        if (!compact || (compact.key === stack.key && !compact.trunk)) {
          memberships.set(identity, compactStackMembership(stack, index + 1, hasOpenPr)!);
        }
        if (isStackMerge(pr) && memberships.get(identity)?.key === stack.key) merges.set(identity, pr);
      }
    }
  }
  const trunks = new Map<string, string>();
  for (const pr of ordered) {
    const member = memberships.get(`${stackRepository(pr)}#${pr.number}`);
    // The lowest attached PR supplies a trunk for compact rows from older peers.
    const trunk = member?.trunk ?? (member?.position === 1 ? pr.baseRefName : undefined);
    if (member && trunk) trunks.set(member.key, trunk);
  }
  const groups = new Map<string, StackRollupGroup>();
  const list: Array<PrSummary | StackRollupGroup> = [];
  for (const pr of ordered) {
    const identity = `${stackRepository(pr)}#${pr.number}`;
    const member = memberships.get(identity);
    const trunk = member && trunks.get(member.key);
    if (!member || !trunk || member.count < 2) {
      list.push(pr);
      continue;
    }
    // The input is open-first, newest-first, so the first attached member
    // sets the group's slot even when its bottom layer has since merged.
    let group = groups.get(member.key);
    if (!group) {
      group = { stack: member, trunk, rows: [] };
      groups.set(member.key, group);
      list.push(group);
    }
    group.rows.push({ pr: reconcileStackMerge(pr, merges.get(identity)), member });
  }
  for (const group of groups.values()) {
    group.rows.sort((a, b) => b.member.position - a.member.position);
  }
  return list;
}
