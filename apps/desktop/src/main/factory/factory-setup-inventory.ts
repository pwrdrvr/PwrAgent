import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRepoThread } from "@pwragent/shared/factory-delivery-loop";
import { FACTORY_PEER_LOCAL_ITEMS_LIMIT, type FactoryPeerLocalItemsResponse } from "@pwragent/shared/factory-workflow";

const WIRE_ERROR_NAME_BY_CODE = new Map<number, string>(
  Object.entries(WireErrorCode).map(([name, code]) => [code, name]),
);

const DENIED_WIRE_CODES = new Set<number>([
  WireErrorCode.ERR_SCOPE_DENIED,
  WireErrorCode.ERR_PEER_REVOKED,
  WireErrorCode.ERR_AUTH_FAILED,
  WireErrorCode.ERR_LINK_ORIGIN_FENCED,
]);
const UNSUPPORTED_WIRE_CODES = new Set<number>([
  WireErrorCode.ERR_PROFILE_UNSUPPORTED,
  WireErrorCode.ERR_UNSUPPORTED_VERSION,
  WireErrorCode.ERR_UPGRADE_REQUIRED,
]);
const DISCONNECTED_WIRE_CODES = new Set<number>([
  WireErrorCode.ERR_PEER_DISCONNECTED,
  WireErrorCode.ERR_PEER_OFFLINE,
]);
const VALIDATION_WIRE_CODES = new Set<number>([
  WireErrorCode.ERR_INVALID_REQUEST,
  WireErrorCode.ERR_PROTOCOL_VIOLATION,
  WireErrorCode.ERR_ITEM_TOO_LARGE,
  WireErrorCode.ERR_FRAME_TOO_LARGE,
]);

/** Only locally constructed diagnostics are safe to include in setup responses. */
export class IncompleteFactoryPeerInventory extends Error {
  constructor(label: string, reason: string) {
    super(`Factory thread ownership inventory from ${label} is incomplete. ${reason}`);
  }
}

/** Locally constructed, actionable peer inventory diagnostic; never echoes untrusted remote text. */
export function describeFactoryPeerInventoryError(label: string, error: unknown): string {
  if (error instanceof IncompleteFactoryPeerInventory) return error.message;
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  const name = error instanceof Error ? error.name : undefined;
  if (typeof code === "number") {
    const wireName = WIRE_ERROR_NAME_BY_CODE.get(code);
    if (wireName) {
      if (DENIED_WIRE_CODES.has(code)) {
        return `Factory ownership inventory from ${label} was denied (${wireName}). Ensure both machines run a matching PwrAgent version with full Factory federation access and reconnect.`;
      }
      if (UNSUPPORTED_WIRE_CODES.has(code)) {
        return `Factory ownership inventory from ${label} is unsupported (${wireName}). Update PwrAgent on ${label}.`;
      }
      if (code === WireErrorCode.ERR_DEADLINE_EXCEEDED) {
        return `Factory ownership inventory from ${label} timed out (${wireName}).`;
      }
      if (code === WireErrorCode.ERR_CANCELLED) {
        return `Factory ownership inventory from ${label} was cancelled (${wireName}).`;
      }
      if (DISCONNECTED_WIRE_CODES.has(code)) {
        return `Factory ownership inventory from ${label} failed because the peer disconnected (${wireName}).`;
      }
      if (VALIDATION_WIRE_CODES.has(code)) {
        return `Factory ownership inventory from ${label} failed validation (${wireName}).`;
      }
      return `Factory ownership inventory from ${label} failed on the peer (${wireName}).`;
    }
  }
  if (name === "FactoryPeerUnsupportedError" || code === "method_not_found") {
    return `Factory ownership inventory from ${label} is unsupported (method_not_found). Update PwrAgent on ${label}.`;
  }
  if (code === "capability_denied" || code === "forbidden") {
    return `Factory ownership inventory from ${label} was denied (${code}). Ensure both machines run a matching PwrAgent version with full Factory federation access and reconnect.`;
  }
  if (code === "deadline_expired" || code === "timeout" || name === "TimeoutError") {
    return `Factory ownership inventory from ${label} timed out (${typeof code === "string" ? code : "timeout"}).`;
  }
  if (name === "AbortError") {
    return `Factory ownership inventory from ${label} was cancelled (AbortError).`;
  }
  if (code === "target_unavailable" || code === "missing_target") {
    return `Factory ownership inventory from ${label} failed because the peer disconnected (${code}).`;
  }
  return `Factory ownership inventory from ${label} is unavailable.`;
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
  const memberSet = new Set(members);
  const branches = new Set<string>();
  const pullRequests = new Set<number>();
  const byHost = new Map<string, Set<string>>();
  let unverified = false;
  for (const row of rows) {
    if (row.status !== "offline") continue;
    const instanceId = parseThreadUrl(row.threadRef)?.instanceId;
    if (!instanceId || !memberSet.has(instanceId)) {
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
