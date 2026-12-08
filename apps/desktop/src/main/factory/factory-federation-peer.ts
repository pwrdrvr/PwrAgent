import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FederationConnectionState } from "@pwragent/shared/contracts/federation";
import {
  collectCanonicalRepositoryKeys,
  normalizeCanonicalRepositoryKey,
  sharesCanonicalRepository,
} from "@pwragent/shared/factory-federation";
import {
  FACTORY_PROJECT_PAGE_LIMIT,
  type FactoryLinkedThreadSummary,
  type FactoryLocalPullRequestState,
  type FactoryPeerPrStatesRequest,
  type FactoryPeerPrSubject,
} from "@pwragent/shared/factory-projection";
import {
  FACTORY_PEER_LOCAL_ITEMS_LIMIT,
  type FactoryAdvanceLocalStepOverrideKind,
  type FactoryAdvanceLocalStepRequestPayload,
  type FactoryLocalItem,
  type FactoryOpenLocalPrRequestPayload,
  type FactoryPeerLocalItemsRequest,
} from "@pwragent/shared/factory-workflow";

const MAX_REPO_KEYS_PER_REQUEST = 100;
const HEX_OID_RE = /^[0-9a-f]{7,64}$/i;
const VALID_OVERRIDES = new Set<FactoryAdvanceLocalStepOverrideKind>([
  "open_pr_now",
  "skip",
  "continue_gate",
  "continue_without_fixing",
  "abort_rebase",
  "hold",
  "release_hold",
  "commit_only",
]);

function assertRecord(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${label} must be an object.`);
  }
  const record = raw as Record<string, unknown>;
  if ("federationTarget" in record && record.federationTarget !== undefined) {
    throw new Error(`${label} must not carry a recursive federationTarget.`);
  }
  if ("instanceId" in record && record.instanceId !== undefined) {
    throw new Error(`${label} must not carry a recursive instanceId.`);
  }
  return record;
}

function readBoundedString(
  value: unknown,
  field: string,
  maxLength: number,
  required = true,
): string | undefined {
  if (value === undefined || value === null) {
    if (required) throw new Error(`${field} is required.`);
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`${field} must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    if (required) throw new Error(`${field} must not be empty.`);
    return undefined;
  }
  if (trimmed.length > maxLength) {
    throw new Error(`${field} exceeds maximum length (${maxLength}).`);
  }
  return trimmed;
}

export function validateFactoryPeerLocalItemsRequest(raw: unknown): FactoryPeerLocalItemsRequest {
  const record = assertRecord(raw, "Factory peer local items request");
  if (!Array.isArray(record.repositoryKeys)) {
    throw new Error("repositoryKeys must be an array.");
  }
  if (record.repositoryKeys.length > MAX_REPO_KEYS_PER_REQUEST) {
    throw new Error(`repositoryKeys exceeds maximum length (${MAX_REPO_KEYS_PER_REQUEST}).`);
  }
  const keys = new Set<string>();
  for (const entry of record.repositoryKeys) {
    if (typeof entry !== "string") {
      throw new Error("Each repositoryKey must be a string.");
    }
    const normalized = normalizeCanonicalRepositoryKey(entry);
    if (normalized) keys.add(normalized);
  }
  return { repositoryKeys: [...keys] };
}

export function validateFactoryPeerPrStatesRequest(raw: unknown): FactoryPeerPrStatesRequest {
  const record = assertRecord(raw, "Factory peer PR states request");
  const repoRaw = record.repository;
  if (!repoRaw || typeof repoRaw !== "object" || Array.isArray(repoRaw)) {
    throw new Error("repository is required.");
  }
  const repoRecord = repoRaw as Record<string, unknown>;
  if (repoRecord.host !== "github.com") {
    throw new Error("Only github.com repositories are supported.");
  }
  const owner = readBoundedString(repoRecord.owner, "repository.owner", 120)!;
  const name = readBoundedString(repoRecord.name, "repository.name", 120)!;
  if (owner.includes("/") || name.includes("/")) {
    throw new Error("repository owner and name must not contain slashes.");
  }

  if (!Array.isArray(record.pullRequests)) {
    throw new Error("pullRequests must be an array.");
  }
  if (record.pullRequests.length > FACTORY_PROJECT_PAGE_LIMIT) {
    throw new Error(`pullRequests exceeds maximum page size (${FACTORY_PROJECT_PAGE_LIMIT}).`);
  }
  const pullRequests: FactoryPeerPrSubject[] = [];
  const seen = new Set<number>();
  for (const item of record.pullRequests) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Each pull request subject must be an object.");
    }
    const pr = item as Record<string, unknown>;
    if (typeof pr.number !== "number" || !Number.isSafeInteger(pr.number) || pr.number <= 0) {
      throw new Error("Each pull request subject requires a positive integer number.");
    }
    if (seen.has(pr.number)) continue;
    seen.add(pr.number);
    const headOid = readBoundedString(pr.headOid, "pullRequest.headOid", 64, false);
    const baseOid = readBoundedString(pr.baseOid, "pullRequest.baseOid", 64, false);
    if (headOid && !HEX_OID_RE.test(headOid)) {
      throw new Error("Invalid pullRequest.headOid.");
    }
    if (baseOid && !HEX_OID_RE.test(baseOid)) {
      throw new Error("Invalid pullRequest.baseOid.");
    }
    pullRequests.push({
      number: pr.number,
      ...(headOid ? { headOid } : {}),
      ...(baseOid ? { baseOid } : {}),
    });
  }
  return {
    repository: { host: "github.com", owner, name },
    pullRequests,
  };
}

export function validateFactoryRemoteAdvanceStepRequest(
  raw: unknown,
): Omit<FactoryAdvanceLocalStepRequestPayload, "instanceId"> {
  const record = assertRecord(raw, "Factory advance step request");
  const projectKey = readBoundedString(record.projectKey, "projectKey", 1024)!;
  if (typeof record.backend !== "string" || !isAppServerBackendKind(record.backend)) {
    throw new Error("Invalid thread backend.");
  }
  const threadId = readBoundedString(record.threadId, "threadId", 256)!;
  const stepId = readBoundedString(record.stepId, "stepId", 128)!;
  let override: FactoryAdvanceLocalStepOverrideKind | undefined;
  if (record.override !== undefined) {
    if (typeof record.override !== "string" || !VALID_OVERRIDES.has(record.override as FactoryAdvanceLocalStepOverrideKind)) {
      throw new Error("Invalid Factory step override.");
    }
    override = record.override as FactoryAdvanceLocalStepOverrideKind;
  }
  const commitMessage = readBoundedString(record.commitMessage, "commitMessage", 4096, false);
  const branchName = readBoundedString(record.branchName, "branchName", 255, false);
  const ownerProjectKey = readBoundedString(record.ownerProjectKey, "ownerProjectKey", 1024, false);
  if (record.draft !== undefined && typeof record.draft !== "boolean") {
    throw new Error("draft must be a boolean.");
  }
  return {
    projectKey,
    backend: record.backend,
    threadId,
    stepId,
    ...(override ? { override } : {}),
    ...(commitMessage ? { commitMessage } : {}),
    ...(branchName ? { branchName } : {}),
    ...(record.draft !== undefined ? { draft: record.draft } : {}),
    ...(ownerProjectKey ? { ownerProjectKey } : {}),
  };
}

export function validateFactoryRemoteOpenPrRequest(
  raw: unknown,
): Omit<FactoryOpenLocalPrRequestPayload, "instanceId"> {
  const record = assertRecord(raw, "Factory open pull request payload");
  const projectKey = readBoundedString(record.projectKey, "projectKey", 1024)!;
  if (typeof record.backend !== "string" || !isAppServerBackendKind(record.backend)) {
    throw new Error("Invalid thread backend.");
  }
  const threadId = readBoundedString(record.threadId, "threadId", 256)!;
  if (record.draft !== undefined && typeof record.draft !== "boolean") {
    throw new Error("draft must be a boolean.");
  }
  if (record.ignoreBehindBase !== undefined && typeof record.ignoreBehindBase !== "boolean") {
    throw new Error("ignoreBehindBase must be a boolean.");
  }
  const title = readBoundedString(record.title, "title", 300, false);
  const body = readBoundedString(record.body, "body", 32_768, false);
  const branchName = readBoundedString(record.branchName, "branchName", 255, false);
  const ownerProjectKey = readBoundedString(record.ownerProjectKey, "ownerProjectKey", 1024, false);
  return {
    projectKey,
    backend: record.backend,
    threadId,
    ...(record.draft !== undefined ? { draft: record.draft } : {}),
    ...(title ? { title } : {}),
    ...(body ? { body } : {}),
    ...(branchName ? { branchName } : {}),
    ...(record.ignoreBehindBase !== undefined ? { ignoreBehindBase: record.ignoreBehindBase } : {}),
    ...(ownerProjectKey ? { ownerProjectKey } : {}),
  };
}

export interface FactoryRepositoryProjectDescriptor {
  key: string;
  label?: string;
  repositoryKey?: string;
  repositoryKeys?: readonly string[];
  origin?: { host?: string; owner: string; repository?: string; name?: string };
}

/**
 * Maps each local owner `directory:...` project key whose canonical repository
 * identity matches `requestedRepoKeys` to the matched canonical `repositoryKey`.
 */
export function matchOwnerProjectsByRepositoryKeys(
  projects: readonly FactoryRepositoryProjectDescriptor[],
  requestedRepoKeys: readonly string[],
): Map<string, string> {
  const requestedSet = new Set<string>();
  for (const key of requestedRepoKeys) {
    const normalized = normalizeCanonicalRepositoryKey(key);
    if (normalized) requestedSet.add(normalized);
  }
  const matched = new Map<string, string>();
  if (requestedSet.size === 0) return matched;

  for (const project of projects) {
    if (!project.key.startsWith("directory:")) continue;
    const candidateKeys = collectCanonicalRepositoryKeys(project);
    if (!sharesCanonicalRepository(candidateKeys, requestedSet)) continue;
    const matchedRepoKey = candidateKeys.find((candidate) => requestedSet.has(candidate));
    if (matchedRepoKey) {
      matched.set(project.key, matchedRepoKey);
    }
  }
  return matched;
}

/**
 * Remaps owner-returned `FactoryLocalItem`s onto the viewer's matching local
 * project keys, stamping peer identity and collision-free keys & thread URLs.
 * Unmatched repositories are dropped fail-closed.
 */
export function remapPeerLocalItemsForViewer(params: {
  items: readonly FactoryLocalItem[];
  instanceId: string;
  instanceLabel: string;
  peerStatus?: FederationConnectionState;
  viewerProjectsByRepoKey: ReadonlyMap<string, { projectKey: string; projectLabel: string }>;
}): FactoryLocalItem[] {
  const { items, instanceId, instanceLabel, peerStatus = "connected", viewerProjectsByRepoKey } = params;
  const online = peerStatus === "connected";
  const result: FactoryLocalItem[] = [];
  const seenKeys = new Set<string>();

  for (const item of items) {
    if (result.length >= FACTORY_PEER_LOCAL_ITEMS_LIMIT) break;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (typeof item.backend !== "string" || !isAppServerBackendKind(item.backend)) continue;
    const threadId = typeof item.threadId === "string" ? item.threadId.trim() : "";
    if (!threadId) continue;
    const normalizedRepo = normalizeCanonicalRepositoryKey(item.repositoryKey);
    if (!normalizedRepo) continue;
    const viewerProject = viewerProjectsByRepoKey.get(normalizedRepo);
    if (!viewerProject) continue;

    const ownerProjectKey = item.ownerProjectKey ?? item.projectKey;
    const key: `thread:${string}` = `thread:${instanceId}:${item.backend}:${threadId}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    result.push({
      ...item,
      threadId,
      agentRunning: online && item.agentRunning === true,
      key,
      projectKey: viewerProject.projectKey,
      projectLabel: viewerProject.projectLabel,
      repositoryKey: normalizedRepo,
      ownerProjectKey,
      threadRef: buildThreadUrl({
        backend: item.backend,
        threadId,
        instanceId,
      }),
      peer: {
        instanceId,
        instanceLabel,
        status: peerStatus,
      },
    });
  }

  return result;
}

/**
 * Authoritatively stamps the authenticated peer's identity, status, and remote
 * thread URLs onto an owner-computed `FactoryLocalPullRequestState` before
 * merging into the viewer's PR projection. Malformed thread URLs are dropped
 * fail-closed and peer-supplied `instanceId`/`peerStatus` are never trusted.
 */
export function stampPeerPrStateForViewer(
  state: FactoryLocalPullRequestState,
  peer: {
    instanceId: string;
    instanceLabel: string;
    peerStatus?: FederationConnectionState;
  },
): FactoryLocalPullRequestState {
  const peerStatus = peer.peerStatus ?? "connected";
  const online = peerStatus === "connected";
  const stampedThreads: FactoryLinkedThreadSummary[] = [];
  for (const thread of state.threads) {
    const parsed = parseThreadUrl(thread.threadRef);
    if (!parsed?.backend || !parsed.threadId) continue;
    const threadRef = buildThreadUrl({
      backend: parsed.backend,
      threadId: parsed.threadId,
      instanceId: peer.instanceId,
    });
    const running = online && thread.running;
    const settled = thread.settled;
    const snoozed = !settled && !running && thread.snoozed;
    stampedThreads.push({
      ...thread,
      threadRef,
      running,
      snoozed,
      ...(snoozed && thread.snoozedUntil !== undefined ? { snoozedUntil: thread.snoozedUntil } : { snoozedUntil: undefined }),
      settled,
      instanceId: peer.instanceId,
      instanceLabel: peer.instanceLabel,
      peerStatus,
    });
  }
  const managedReview = state.managedReview === "running" && !online
    ? undefined
    : state.managedReview;
  const agentRunning = online && (stampedThreads.some((thread) => thread.running) || managedReview === "running");
  const settled = stampedThreads.length > 0 && !agentRunning && stampedThreads.every((thread) => thread.settled);
  const snoozedThreads = stampedThreads.filter((thread) => thread.snoozed);
  const snoozed = stampedThreads.length > 0
    && !agentRunning
    && !settled
    && snoozedThreads.length > 0
    && stampedThreads.every((thread) => thread.snoozed || thread.settled);
  const snoozedUntil = snoozed
    ? snoozedThreads.reduce<number | undefined>((earliest, thread) => {
      if (thread.snoozedUntil === undefined) return earliest;
      return earliest === undefined ? thread.snoozedUntil : Math.min(earliest, thread.snoozedUntil);
    }, undefined)
    : undefined;

  return {
    ...state,
    threads: stampedThreads,
    agentRunning,
    snoozed,
    ...(snoozedUntil !== undefined ? { snoozedUntil } : { snoozedUntil: undefined }),
    settled,
    ...(managedReview ? { managedReview } : { managedReview: undefined }),
  };
}
