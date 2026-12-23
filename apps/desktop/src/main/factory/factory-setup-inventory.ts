import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRepoThread } from "@pwragent/shared/factory-delivery-loop";
import { FACTORY_PEER_LOCAL_ITEMS_LIMIT, type FactoryPeerLocalItemsResponse } from "@pwragent/shared/factory-workflow";

/** Only locally constructed diagnostics are safe to include in setup responses. */
export class IncompleteFactoryPeerInventory extends Error {
  constructor(label: string, reason: string) {
    super(`Factory thread ownership inventory from ${label} is incomplete. ${reason}`);
  }
}

/** Never turn absence, a truncated list or an unusable row into proof of no owner. */
export function checkedPeerInventory(response: FactoryPeerLocalItemsResponse | undefined, repositoryKey: string, label: string) {
  if (response?.truncated) {
    throw new IncompleteFactoryPeerInventory(label, `Peer truncated the inventory (limit ${FACTORY_PEER_LOCAL_ITEMS_LIMIT}).`);
  }
  if (!response?.deliveryOwnership || !Object.hasOwn(response.deliveryOwnership, repositoryKey)) {
    throw new IncompleteFactoryPeerInventory(label, `Missing inventory for ${repositoryKey}.`);
  }
  const threads = response.deliveryOwnership[repositoryKey];
  if (!Array.isArray(threads)) {
    throw new IncompleteFactoryPeerInventory(label, `Invalid inventory for ${repositoryKey}.`);
  }
  if (threads.length > FACTORY_PEER_LOCAL_ITEMS_LIMIT) {
    throw new IncompleteFactoryPeerInventory(label, `Received ${threads.length} threads (limit ${FACTORY_PEER_LOCAL_ITEMS_LIMIT}).`);
  }
  const strings = (value: unknown) => Array.isArray(value) && value.every((entry) => typeof entry === "string");
  const optionalText = (value: unknown) => value === undefined || typeof value === "string";
  if (!threads.every((row) => {
    const ref = typeof row?.threadRef === "string" ? parseThreadUrl(row.threadRef) : undefined;
    return ref?.backend && !ref.instanceId && typeof row.title === "string"
      && (row.status === "idle" || row.status === "active")
      && (row.adoptionAllowed === undefined || typeof row.adoptionAllowed === "boolean") && optionalText(row.worktreePath)
      && strings(row.branches) && strings(row.issueReferences) && Array.isArray(row.pullRequests)
      && row.pullRequests.every((pr) => Number.isSafeInteger(pr?.number) && pr.number > 0
        && optionalText(pr.repositoryKey) && optionalText(pr.url) && optionalText(pr.title)
        && optionalText(pr.headBranch) && (pr.issueReferences === undefined || strings(pr.issueReferences)));
  })) throw new IncompleteFactoryPeerInventory(label, `Invalid thread in inventory for ${repositoryKey}.`);
  return threads;
}

const NAMED_BRANCH_LIMIT = 5;

/** Every checkout can have these, so a thread on one does not own it. */
const BASE_BRANCHES: ReadonlySet<string> = new Set(["main", "master", "develop", "trunk"]);

/**
 * An absent member of a shared project keeps the branches and pull requests its
 * threads had when last seen. Local work on them waits; other work goes on.
 * Any other absent instance leaves ownership unverified.
 */
export function holdAbsentMemberBranches(rows: readonly FactoryRepoThread[], members: readonly string[]) {
  const branches = new Set<string>();
  const pullRequests = new Set<number>();
  const byHost = new Map<string, Set<string>>();
  let unverified = false;
  for (const row of rows) {
    if (row.status !== "offline") continue;
    const instanceId = parseThreadUrl(row.threadRef)?.instanceId;
    if (!instanceId || !members.includes(instanceId)) {
      unverified = true;
      continue;
    }
    const names = byHost.get(row.hostLabel) ?? new Set<string>();
    byHost.set(row.hostLabel, names);
    for (const branch of row.branches) {
      if (BASE_BRANCHES.has(branch)) continue;
      branches.add(branch);
      names.add(branch);
    }
    for (const { number, headBranch } of row.pullRequests) {
      pullRequests.add(number);
      const branch = headBranch && !BASE_BRANCHES.has(headBranch) ? headBranch : undefined;
      if (branch) branches.add(branch);
      names.add(branch ?? `#${number}`);
    }
  }
  const held = (row: FactoryRepoThread) => row.branches.some((branch) => branches.has(branch))
    || row.pullRequests.some((pr) => pullRequests.has(pr.number) || Boolean(pr.headBranch && branches.has(pr.headBranch)));
  const notices = [...byHost].filter(([, names]) => names.size).map(([label, names]) => {
    const extra = names.size - NAMED_BRANCH_LIMIT;
    const listed = [...names].slice(0, NAMED_BRANCH_LIMIT).join(", ");
    return `${label} is offline. Its branches stay with it: ${listed}${extra > 0 ? ` and ${extra} more` : ""}.`;
  });
  return {
    unverified, notices,
    rows: rows.map((row) => row.adoptionAllowed && held(row) ? { ...row, adoptionAllowed: false } : row),
  };
}
