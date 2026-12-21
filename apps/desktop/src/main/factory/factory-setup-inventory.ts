import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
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
