import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { FACTORY_PEER_LOCAL_ITEMS_LIMIT, type FactoryPeerLocalItemsResponse } from "@pwragent/shared/factory-workflow";

/** Never turn absence, a truncated list or an unusable row into proof of no owner. */
export function checkedPeerInventory(response: FactoryPeerLocalItemsResponse | undefined, repositoryKey: string, label: string) {
  const threads = response?.deliveryOwnership?.[repositoryKey];
  const strings = (value: unknown) => Array.isArray(value) && value.every((entry) => typeof entry === "string");
  const optionalText = (value: unknown) => value === undefined || typeof value === "string";
  if (response?.truncated || !Array.isArray(threads) || threads.length > FACTORY_PEER_LOCAL_ITEMS_LIMIT
    || !threads.every((row) => {
      const ref = typeof row?.threadRef === "string" ? parseThreadUrl(row.threadRef) : undefined;
      return ref?.backend && !ref.instanceId && typeof row.title === "string"
        && (row.status === "idle" || row.status === "active")
        && strings(row.branches) && strings(row.issueReferences) && Array.isArray(row.pullRequests)
        && row.pullRequests.every((pr) => Number.isSafeInteger(pr?.number) && pr.number > 0
          && optionalText(pr.repositoryKey) && optionalText(pr.url) && optionalText(pr.title)
          && optionalText(pr.headBranch) && (pr.issueReferences === undefined || strings(pr.issueReferences)));
    })) throw new Error(`Factory thread ownership inventory from ${label} is incomplete.`);
  return threads;
}
