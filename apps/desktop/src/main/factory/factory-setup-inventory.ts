import { factoryPeerDenialGuidance } from "./factory-peer-access";
import { WireErrorCode } from "@pwragent/shared/contracts/pwf3";
import { parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FactoryRepoThread } from "@pwragent/shared/factory-delivery-loop";
import { FACTORY_FEDERATION_CAPABILITY, FACTORY_PEER_LOCAL_ITEMS_LIMIT, type FactoryPeerLocalItemsResponse } from "@pwragent/shared/factory-workflow";

const WIRE_ERROR_NAME_BY_CODE = new Map<number, string>(
  Object.entries(WireErrorCode).map(([name, code]) => [code, name]),
);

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
      const guidance = factoryPeerDenialGuidance(code);
      if (guidance) {
        return `Factory ownership inventory from ${label} was denied (${wireName}). ${guidance}`;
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
    return `Factory ownership inventory from ${label} was denied (${code}). ${factoryPeerDenialGuidance(code)}`;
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
      && (row.adoptionAllowed === undefined || typeof row.adoptionAllowed === "boolean")
      && row.offlineHoldReason === undefined && optionalText(row.worktreePath)
      && strings(row.branches) && strings(row.issueReferences) && Array.isArray(row.pullRequests)
      && row.pullRequests.every((pr) => Number.isSafeInteger(pr?.number) && pr.number > 0
        && optionalText(pr.repositoryKey) && optionalText(pr.url) && optionalText(pr.title)
        && optionalText(pr.headBranch) && (pr.issueReferences === undefined || strings(pr.issueReferences)));
  })) throw new IncompleteFactoryPeerInventory(label, `Invalid thread in inventory for ${repositoryKey}.`);
  return threads;
}

const NAMED_BRANCH_LIMIT = 5;
const MAX_OFFLINE_HOST_NOTICES = 5;
const MAX_NAMED_SKIPPED_PEERS = 5;
const MAX_HELD_THREADS = 16;
const MAX_TOKEN_LENGTH = 80;
const MAX_HOLD_REASON_LENGTH = 256;

/** Every checkout can have these, so a thread on one does not own it. */
const NON_OWNED_BRANCHES: ReadonlySet<string> = new Set(["main", "master", "develop", "trunk", "HEAD"]);

export function isNonOwnedFactoryBranch(branch: string | undefined): boolean {
  const trimmed = branch?.trim();
  return !trimmed || NON_OWNED_BRANCHES.has(trimmed);
}

function compactToken(value: string, maxLength = MAX_TOKEN_LENGTH): string {
  const singleLine = value.replace(/\s+/g, " ").trim();
  return singleLine.length > maxLength ? singleLine.slice(0, maxLength - 1) + "…" : singleLine;
}

/** Classify the same connected snapshot used for RPCs. Only name missing requirements. */
export function factoryOwnershipPeers<T extends {
  target: { instanceId: string };
  label: string;
  capabilities: readonly string[];
}>(connected: readonly T[]) {
  const eligible: T[] = [];
  const skippedIds = new Set<string>();
  const shown: string[] = [];
  for (const peer of connected) {
    const missing = [FACTORY_FEDERATION_CAPABILITY, "thread_navigation"]
      .filter((capability) => !peer.capabilities.includes(capability));
    if (!missing.length) {
      eligible.push(peer);
      continue;
    }
    skippedIds.add(peer.target.instanceId);
    const label = compactToken(peer.label) || compactToken(peer.target.instanceId);
    // Keep the first five in stable order without sorting the whole fleet.
    shown.push(`${label} (missing ${missing.join(" and ")})`);
    shown.sort();
    if (shown.length > MAX_NAMED_SKIPPED_PEERS) shown.pop();
  }
  const more = connected.length - eligible.length - shown.length;
  const notice = shown.length
    ? `${eligible.length} of ${connected.length} connected ${connected.length === 1 ? "peer" : "peers"} advertised both capabilities for Factory ownership checks. `
      + `Skipped ${shown.join(", ")}${more ? ` and ${more} more` : ""}.`
    : undefined;
  return { eligible, skippedIds, notice };
}

interface OfflineHostHoldState {
  instanceId: string;
  label: string;
  isMember: boolean;
  names: Set<string>;
  baseOnlyThreads: number;
  unbranchedThreads: number;
}

function addOwnedHost(index: Map<string, Set<string>>, key: string, hostId: string): void {
  let hosts = index.get(key);
  if (!hosts) {
    hosts = new Set<string>();
    index.set(key, hosts);
  }
  hosts.add(hostId);
}

function addOwnedPrHost(index: Map<number, Set<string>>, number: number, hostId: string): void {
  let hosts = index.get(number);
  if (!hosts) {
    hosts = new Set<string>();
    index.set(number, hosts);
  }
  hosts.add(hostId);
}

/**
 * An offline machine with known project threads keeps the branches and pull
 * requests those threads had when last seen, whether or not it belongs to a
 * shared project. Local work on them waits; owner-local setup, routing preview
 * and work on other branches continue. Only an offline row without an
 * identifiable machine leaves ownership unverified.
 */
export function holdAbsentMemberBranches(
  rows: readonly FactoryRepoThread[],
  members: readonly string[] = [],
  options?: { suppressNoticeInstanceIds?: ReadonlySet<string>; preserveAdoptionAllowed?: boolean },
) {
  const memberSet = new Set(members);
  const sharedProject = memberSet.size > 0;
  const branches = new Set<string>();
  const pullRequests = new Set<number>();
  const branchOwners = new Map<string, Set<string>>();
  const prOwners = new Map<number, Set<string>>();
  const byHost = new Map<string, OfflineHostHoldState>();
  const unverifiedReasons: string[] = [];
  let unverified = false;
  for (const row of rows) {
    if (row.status !== "offline") continue;
    const instanceId = parseThreadUrl(row.threadRef)?.instanceId?.trim();
    if (!instanceId) {
      unverified = true;
      const reason = "An offline project thread has no identifiable machine, so ownership could not be verified.";
      if (!unverifiedReasons.includes(reason)) unverifiedReasons.push(reason);
      continue;
    }
    const rawLabel = compactToken(row.hostLabel);
    let host = byHost.get(instanceId);
    if (!host) {
      host = {
        instanceId,
        label: rawLabel || compactToken(instanceId),
        isMember: memberSet.has(instanceId),
        names: new Set<string>(),
        baseOnlyThreads: 0,
        unbranchedThreads: 0,
      };
      byHost.set(instanceId, host);
    } else if (host.label === compactToken(instanceId) && rawLabel && rawLabel !== compactToken(instanceId)) {
      host.label = rawLabel;
    }
    let ownedInRow = 0;
    let hasBaseBranch = false;
    for (const rawBranch of row.branches) {
      const branch = rawBranch.trim();
      if (!branch) continue;
      if (NON_OWNED_BRANCHES.has(branch)) {
        if (branch !== "HEAD") hasBaseBranch = true;
        continue;
      }
      branches.add(branch);
      addOwnedHost(branchOwners, branch, instanceId);
      host.names.add(compactToken(branch));
      ownedInRow += 1;
    }
    for (const { number, headBranch } of row.pullRequests) {
      pullRequests.add(number);
      addOwnedPrHost(prOwners, number, instanceId);
      const head = headBranch?.trim();
      const ownedHead = head && !NON_OWNED_BRANCHES.has(head) ? head : undefined;
      if (ownedHead) {
        branches.add(ownedHead);
        addOwnedHost(branchOwners, ownedHead, instanceId);
      }
      host.names.add(ownedHead ? compactToken(ownedHead) : `#${number}`);
      ownedInRow += 1;
    }
    if (ownedInRow === 0) {
      if (hasBaseBranch) host.baseOnlyThreads += 1;
      else host.unbranchedThreads += 1;
    }
  }
  const formatHoldReason = (matchedItems: ReadonlySet<string>, matchedHostIds: ReadonlySet<string>): string => {
    const hostLabels = [...new Set(
      [...matchedHostIds].map((id) => byHost.get(id)?.label ?? compactToken(id)),
    )].sort();
    const shownHosts = hostLabels.slice(0, 3);
    const extraHosts = hostLabels.length - shownHosts.length;
    const hostList = `${shownHosts.join(", ")}${extraHosts > 0 ? ` and ${extraHosts} more` : ""}`;
    const items = [...matchedItems].sort();
    const shownItems = items.slice(0, NAMED_BRANCH_LIMIT).join(", ");
    const extraItems = items.length - NAMED_BRANCH_LIMIT;
    const itemList = `${shownItems}${extraItems > 0 ? ` and ${extraItems} more` : ""}`;
    let suppressedCount = 0;
    for (const id of matchedHostIds) {
      if (options?.suppressNoticeInstanceIds?.has(id)) suppressedCount += 1;
    }
    const reason = suppressedCount > 0 && suppressedCount === matchedHostIds.size
      ? `Held while ${hostList} ownership inventory is unavailable (${itemList}).`
      : suppressedCount > 0
        ? `Held while ${hostList} ownership inventory is unavailable or offline (${itemList}).`
        : hostLabels.length === 1
          ? `Held while ${hostList} is offline (${itemList} stays with ${hostList}).`
          : `Held while ${hostList} are offline (${itemList}).`;
    return compactToken(reason, MAX_HOLD_REASON_LENGTH);
  };
  const heldLocalCandidates: Array<{ threadRef: string; reason: string }> = [];
  const nextRows = rows.map((row) => {
    if (!row.adoptionAllowed) return row;
    const matchedItems = new Set<string>();
    const matchedHostIds = new Set<string>();
    for (const rawBranch of row.branches) {
      const branch = rawBranch.trim();
      if (!branch || !branches.has(branch)) continue;
      matchedItems.add(compactToken(branch));
      for (const ownerId of branchOwners.get(branch) ?? []) matchedHostIds.add(ownerId);
    }
    for (const pr of row.pullRequests) {
      const head = pr.headBranch?.trim();
      const headHeld = Boolean(head && branches.has(head));
      const numberHeld = pullRequests.has(pr.number);
      if (!headHeld && !numberHeld) continue;
      matchedItems.add(headHeld ? compactToken(head!) : `#${pr.number}`);
      if (headHeld) for (const ownerId of branchOwners.get(head!) ?? []) matchedHostIds.add(ownerId);
      if (numberHeld) for (const ownerId of prOwners.get(pr.number) ?? []) matchedHostIds.add(ownerId);
    }
    if (!matchedItems.size) return row;
    const reason = formatHoldReason(matchedItems, matchedHostIds);
    if (!parseThreadUrl(row.threadRef)?.instanceId) {
      heldLocalCandidates.push({ threadRef: row.threadRef, reason });
    }
    return {
      ...row,
      ...(options?.preserveAdoptionAllowed ? {} : { adoptionAllowed: false }),
      offlineHoldReason: reason,
    };
  });
  heldLocalCandidates.sort((a, b) => a.threadRef.localeCompare(b.threadRef));
  const heldThreads: Record<string, string> = {};
  for (const candidate of heldLocalCandidates.slice(0, MAX_HELD_THREADS)) {
    heldThreads[candidate.threadRef] = candidate.reason;
  }
  const orderedHosts = [...byHost.values()]
    .filter((host) => !options?.suppressNoticeInstanceIds?.has(host.instanceId))
    .sort((a, b) => a.label.localeCompare(b.label) || a.instanceId.localeCompare(b.instanceId));
  const notices: string[] = [];
  for (const host of orderedHosts.slice(0, MAX_OFFLINE_HOST_NOTICES)) {
    const scopeNote = sharedProject && !host.isMember ? " (not in this shared project)" : "";
    if (host.names.size > 0) {
      const sortedNames = [...host.names].sort();
      const extra = sortedNames.length - NAMED_BRANCH_LIMIT;
      const listed = sortedNames.slice(0, NAMED_BRANCH_LIMIT).join(", ");
      notices.push(`${host.label} is offline${scopeNote}. Its branches stay with it: ${listed}${extra > 0 ? ` and ${extra} more` : ""}.`);
    } else if (host.unbranchedThreads > 0) {
      const count = host.unbranchedThreads;
      notices.push(
        `${host.label} is offline${scopeNote}. ${count === 1 ? "1 cached project thread has" : `${count} cached project threads have`} no recorded branch or pull request; local work on other branches continues.`,
      );
    } else if (host.baseOnlyThreads > 0) {
      notices.push(
        `${host.label} is offline${scopeNote}. Its cached project threads were on base branches; no local branches or pull requests are held.`,
      );
    }
  }
  if (orderedHosts.length > MAX_OFFLINE_HOST_NOTICES) {
    const remaining = orderedHosts.length - MAX_OFFLINE_HOST_NOTICES;
    notices.push(
      `And ${remaining} more offline ${remaining === 1 ? "machine holds" : "machines hold"} cached project threads.`,
    );
  }
  return {
    unverified,
    unverifiedReasons,
    notices,
    heldThreads,
    rows: nextRows,
  };
}
