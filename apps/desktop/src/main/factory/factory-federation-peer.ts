import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { buildThreadUrl, parseThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { FederationConnectionState } from "@pwragent/shared/contracts/federation";
import type { FactoryAutopilotMode } from "@pwragent/shared/factory-autopilot";
import {
  applyViewerContinuationPolicy,
  type FactoryContinuationControlAction,
  type FactoryControlThreadContinuationRequest,
} from "@pwragent/shared/factory-continuation";
import {
  buildRemoteFactoryProjectKey,
  collectCanonicalRepositoryKeys,
  normalizeCanonicalRepositoryKey,
  parseRemoteFactoryProjectKey,
  sharesCanonicalRepository,
} from "@pwragent/shared/factory-federation";
import {
  compareFactoryProjectPriority,
  FACTORY_PEER_PROJECTS_LIMIT,
  FACTORY_PROJECT_PAGE_LIMIT,
  type FactoryLinkedThreadSummary,
  type FactoryLocalPullRequestState,
  type FactoryPeerProjectsRequest,
  type FactoryPeerProjectSummary,
  type FactoryPeerPrStatesRequest,
  type FactoryPeerPrSubject,
  type FactoryProjectOption,
  type FactoryProjectPeerHost,
} from "@pwragent/shared/factory-projection";
import type {
  FactoryPeerConfigurableAutopilotMode,
  FactoryPeerPoliciesRequest,
  FactoryRefineryAssignment,
  FactoryRefineryMode,
  FactorySetPeerAutopilotModeRequest,
  FactorySyncRefineryAssignmentRequest,
} from "@pwragent/shared/factory-refinery";
import {
  disposeLocalThread,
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
  if (record.deliveryOwnership !== undefined && record.deliveryOwnership !== true) {
    throw new Error("deliveryOwnership must be true when specified.");
  }
  return { repositoryKeys: [...keys], ...(record.deliveryOwnership ? { deliveryOwnership: true } : {}) };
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
  if (record.landing !== undefined) {
    throw new Error("Confirm local landing from the machine that owns the checkout.");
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

const VALID_PEER_AUTOPILOT_MODES = new Set<FactoryPeerConfigurableAutopilotMode>([
  "off",
  "observe",
  "semi_auto",
]);
const VALID_REFINERY_MODES = new Set<FactoryRefineryMode>(["auto", "pinned", "disabled"]);

export function validateFactoryPeerProjectsRequest(raw: unknown): FactoryPeerProjectsRequest {
  if (raw === undefined || raw === null) return { includeUntracked: true };
  const record = assertRecord(raw, "Factory peer projects request");
  if (record.includeUntracked !== undefined && typeof record.includeUntracked !== "boolean") {
    throw new Error("includeUntracked must be a boolean.");
  }
  return {
    includeUntracked: record.includeUntracked !== false,
  };
}

export function validateFactoryPeerPoliciesRequest(raw: unknown): FactoryPeerPoliciesRequest {
  const record = assertRecord(raw, "Factory peer policies request");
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

export function validateFactorySetPeerAutopilotModeRequest(
  raw: unknown,
): FactorySetPeerAutopilotModeRequest {
  const record = assertRecord(raw, "Factory set peer autopilot mode request");
  const rawRepo = readBoundedString(record.repositoryKey, "repositoryKey", 300)!;
  const repositoryKey = normalizeCanonicalRepositoryKey(rawRepo);
  if (!repositoryKey) {
    throw new Error("repositoryKey must be a valid canonical host/owner/repo identifier.");
  }
  if (
    typeof record.mode !== "string"
    || !VALID_PEER_AUTOPILOT_MODES.has(record.mode as FactoryPeerConfigurableAutopilotMode)
  ) {
    throw new Error("mode must be one of off, observe, or semi_auto.");
  }
  const ownerProjectKey = readBoundedString(record.ownerProjectKey, "ownerProjectKey", 1024, false);
  return {
    repositoryKey,
    mode: record.mode as FactoryPeerConfigurableAutopilotMode,
    ...(ownerProjectKey ? { ownerProjectKey } : {}),
  };
}

const VALID_CONTINUATION_ACTIONS = new Set<FactoryContinuationControlAction>([
  "dispatch",
  "dismiss",
  "set_loop",
  "pause",
  "resume",
]);

/**
 * Compile-time exhaustive wire-field policy for `backend.controlFactoryThreadContinuation`.
 * Adding any field to `FactoryControlThreadContinuationRequest` fails `pnpm typecheck`
 * until explicitly validated and forwarded here.
 */
export const FACTORY_CONTROL_CONTINUATION_WIRE_FIELDS = {
  projectKey: "required",
  backend: "required",
  threadId: "required",
  action: "required",
  prKey: "optional",
  prNumber: "optional",
  prUrl: "optional",
  mergeCommitSha: "optional",
  loopEnabled: "optional",
  pauseDurationMs: "optional",
  automatic: "optional",
  ownerProjectKey: "optional",
} as const satisfies Record<
  keyof Omit<FactoryControlThreadContinuationRequest, "instanceId">,
  "required" | "optional"
>;

const HTTP_URL_RE = /^https?:\/\/\S+$/i;

export function validateFactoryRemoteControlContinuationRequest(
  raw: unknown,
): Omit<FactoryControlThreadContinuationRequest, "instanceId"> {
  const record = assertRecord(raw, "Factory continuation control request");
  const projectKey = readBoundedString(record.projectKey, "projectKey", 1024)!;
  if (typeof record.backend !== "string" || !isAppServerBackendKind(record.backend)) {
    throw new Error("Invalid thread backend.");
  }
  const threadId = readBoundedString(record.threadId, "threadId", 256)!;
  if (
    typeof record.action !== "string"
    || !VALID_CONTINUATION_ACTIONS.has(record.action as FactoryContinuationControlAction)
  ) {
    throw new Error("Invalid Factory continuation action.");
  }
  const action = record.action as FactoryContinuationControlAction;
  const prKey = readBoundedString(record.prKey, "prKey", 256, false);
  const prUrl = readBoundedString(record.prUrl, "prUrl", 512, false);
  if (prUrl && !HTTP_URL_RE.test(prUrl)) {
    throw new Error("prUrl must be an http(s) URL.");
  }
  const mergeCommitSha = readBoundedString(record.mergeCommitSha, "mergeCommitSha", 64, false);
  if (mergeCommitSha && !HEX_OID_RE.test(mergeCommitSha)) {
    throw new Error("Invalid mergeCommitSha.");
  }
  let prNumber: number | undefined;
  if (record.prNumber !== undefined) {
    if (typeof record.prNumber !== "number" || !Number.isSafeInteger(record.prNumber) || record.prNumber <= 0) {
      throw new Error("prNumber must be a positive integer.");
    }
    prNumber = record.prNumber;
  }
  if (record.loopEnabled !== undefined && typeof record.loopEnabled !== "boolean") {
    throw new Error("loopEnabled must be a boolean.");
  }
  if (action === "set_loop" && typeof record.loopEnabled !== "boolean") {
    throw new Error("loopEnabled is required for set_loop.");
  }
  let pauseDurationMs: number | undefined;
  if (record.pauseDurationMs !== undefined) {
    if (
      typeof record.pauseDurationMs !== "number"
      || !Number.isFinite(record.pauseDurationMs)
      || record.pauseDurationMs <= 0
    ) {
      throw new Error("pauseDurationMs must be a positive number.");
    }
    pauseDurationMs = Math.min(record.pauseDurationMs, 30 * 24 * 60 * 60 * 1000);
  }
  if (record.automatic !== undefined && typeof record.automatic !== "boolean") {
    throw new Error("automatic must be a boolean.");
  }
  const ownerProjectKey = readBoundedString(record.ownerProjectKey, "ownerProjectKey", 1024, false);
  return {
    projectKey,
    backend: record.backend,
    threadId,
    action,
    ...(prKey ? { prKey } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(prUrl ? { prUrl } : {}),
    ...(mergeCommitSha ? { mergeCommitSha } : {}),
    ...(record.loopEnabled !== undefined ? { loopEnabled: record.loopEnabled } : {}),
    ...(pauseDurationMs !== undefined ? { pauseDurationMs } : {}),
    ...(record.automatic !== undefined ? { automatic: record.automatic } : {}),
    ...(ownerProjectKey ? { ownerProjectKey } : {}),
  };
}

export function validateFactorySyncRefineryAssignmentRequest(
  raw: unknown,
): FactorySyncRefineryAssignmentRequest {
  const record = assertRecord(raw, "Factory sync refinery assignment request");
  const assignmentRaw = record.assignment;
  if (!assignmentRaw || typeof assignmentRaw !== "object" || Array.isArray(assignmentRaw)) {
    throw new Error("assignment must be an object.");
  }
  const a = assignmentRaw as Record<string, unknown>;
  const rawRepo = readBoundedString(a.repositoryKey, "assignment.repositoryKey", 300)!;
  const repositoryKey = normalizeCanonicalRepositoryKey(rawRepo);
  if (!repositoryKey) {
    throw new Error("assignment.repositoryKey must be a valid canonical host/owner/repo identifier.");
  }
  if (typeof a.mode !== "string" || !VALID_REFINERY_MODES.has(a.mode as FactoryRefineryMode)) {
    throw new Error("assignment.mode must be auto, pinned, or disabled.");
  }
  const mode = a.mode as FactoryRefineryMode;
  const hostInstanceId = readBoundedString(a.hostInstanceId, "assignment.hostInstanceId", 128, mode === "pinned");
  const hostLabel = readBoundedString(a.hostLabel, "assignment.hostLabel", 128, false);
  if (typeof a.epoch !== "number" || !Number.isSafeInteger(a.epoch) || a.epoch < 0) {
    throw new Error("assignment.epoch must be a non-negative safe integer.");
  }
  if (typeof a.updatedAt !== "number" || !Number.isFinite(a.updatedAt) || a.updatedAt < 0) {
    throw new Error("assignment.updatedAt must be a non-negative finite timestamp.");
  }
  const updatedByInstanceId = readBoundedString(
    a.updatedByInstanceId,
    "assignment.updatedByInstanceId",
    128,
    false,
  );
  const assignment: FactoryRefineryAssignment = {
    repositoryKey,
    mode,
    epoch: a.epoch,
    updatedAt: a.updatedAt,
    ...(mode === "pinned" && hostInstanceId ? { hostInstanceId } : {}),
    ...(mode === "pinned" && hostLabel ? { hostLabel } : {}),
    ...(updatedByInstanceId ? { updatedByInstanceId } : {}),
  };
  return { assignment };
}

export interface MergePeerFactoryProjectsPeerInput {
  instanceId: string;
  instanceLabel: string;
  status?: FederationConnectionState;
  projects: readonly FactoryPeerProjectSummary[];
}

/**
 * Merges local `FactoryProjectOption`s with connected peer repositories and
 * previously tracked remote-only `repo:github.com/owner/name` entries.
 *
 * Rules:
 * - Local checkouts remain primary for any canonical `repositoryKey` they cover,
 *   and gain `peers[]` attribution when connected peers also host the same repo.
 * - Peer-only repositories (no local checkout on this machine) are projected as
 *   `remoteOnly: true` options keyed by `repo:github.com/owner/name` with `path: ""`.
 * - Explicitly tracked `repo:...` entries stay visible even while all hosting peers
 *   are offline so tracked remote projects never vanish on transient disconnects.
 * - If a local checkout IS tracked for a repo, any duplicate `repo:...` entry for
 *   that same repo is suppressed so PRs are never read twice.
 */
export function mergeLocalAndPeerFactoryProjects(params: {
  localProjects: readonly FactoryProjectOption[];
  peerBuckets: readonly MergePeerFactoryProjectsPeerInput[];
  tracking?: Readonly<Record<string, boolean>>;
  now?: number;
}): FactoryProjectOption[] {
  const { localProjects, peerBuckets, tracking, now = Date.now() } = params;

  const peersByRepoKey = new Map<string, Map<string, FactoryProjectPeerHost>>();
  const peerMetaByRepoKey = new Map<string, {
    origin: { owner: string; repository: string };
    label: string;
    lastActivityAt?: number;
    recentThreadCount: number;
    activeThreadCount: number;
    linkedPrCount: number;
  }>();

  for (const bucket of peerBuckets) {
    const status = bucket.status ?? "connected";
    let accepted = 0;
    const seenRepoKeysForPeer = new Set<string>();
    for (const summary of bucket.projects) {
      if (accepted >= FACTORY_PEER_PROJECTS_LIMIT) break;
      const repoKey = normalizeCanonicalRepositoryKey(summary.repositoryKey)
        ?? normalizeCanonicalRepositoryKey(
          `github.com/${summary.origin?.owner ?? ""}/${summary.origin?.repository ?? ""}`,
        );
      if (!repoKey || !summary.origin?.owner || !summary.origin?.repository) continue;
      if (seenRepoKeysForPeer.has(repoKey)) continue;
      seenRepoKeysForPeer.add(repoKey);
      accepted += 1;

      const hostMap = peersByRepoKey.get(repoKey) ?? new Map<string, FactoryProjectPeerHost>();
      const validOwnerProjectKey = typeof summary.ownerProjectKey === "string"
        && summary.ownerProjectKey.startsWith("directory:")
        ? summary.ownerProjectKey
        : undefined;
      if (!hostMap.has(bucket.instanceId)) {
        hostMap.set(bucket.instanceId, {
          instanceId: bucket.instanceId,
          instanceLabel: bucket.instanceLabel,
          status,
          ...(validOwnerProjectKey ? { ownerProjectKey: validOwnerProjectKey } : {}),
        });
      }
      peersByRepoKey.set(repoKey, hostMap);

      const prev = peerMetaByRepoKey.get(repoKey);
      const lastActivityAt = Math.max(prev?.lastActivityAt ?? 0, summary.lastActivityAt ?? 0) || undefined;
      peerMetaByRepoKey.set(repoKey, {
        origin: prev?.origin ?? { owner: summary.origin.owner, repository: summary.origin.repository },
        label: prev?.label ?? (summary.label?.trim() || summary.origin.repository),
        lastActivityAt,
        recentThreadCount: (prev?.recentThreadCount ?? 0) + (summary.recentThreadCount ?? 0),
        activeThreadCount: (prev?.activeThreadCount ?? 0) + (summary.activeThreadCount ?? 0),
        linkedPrCount: Math.max(prev?.linkedPrCount ?? 0, summary.linkedPrCount ?? 0),
      });
    }
  }

  const localRepoKeys = new Set<string>();
  const localTrackedRepoKeys = new Set<string>();

  const enrichedLocal: FactoryProjectOption[] = localProjects.map((project) => {
    const keys = collectCanonicalRepositoryKeys(project);
    const isTracked = project.tracked ?? !project.requiresRegistration;
    for (const key of keys) {
      localRepoKeys.add(key);
      if (isTracked) localTrackedRepoKeys.add(key);
    }
    const mergedPeers = new Map<string, FactoryProjectPeerHost>();
    for (const existingPeer of project.peers ?? []) {
      mergedPeers.set(existingPeer.instanceId, existingPeer);
    }
    for (const key of keys) {
      const hosts = peersByRepoKey.get(key);
      if (!hosts) continue;
      for (const [id, host] of hosts.entries()) {
        if (!mergedPeers.has(id)) mergedPeers.set(id, host);
      }
    }
    if (mergedPeers.size === 0) return project;
    const sortedPeers = [...mergedPeers.values()].sort((a, b) => a.instanceId.localeCompare(b.instanceId));
    return {
      ...project,
      peers: sortedPeers,
    };
  });

  const remoteRepoKeys = new Set<string>();
  for (const repoKey of peerMetaByRepoKey.keys()) {
    remoteRepoKeys.add(repoKey);
  }
  for (const [key, enabled] of Object.entries(tracking ?? {})) {
    if (!enabled) continue;
    const parsed = parseRemoteFactoryProjectKey(key);
    if (parsed) {
      remoteRepoKeys.add(parsed.repositoryKey);
    }
  }

  const remoteOptions: FactoryProjectOption[] = [];
  for (const repoKey of remoteRepoKeys) {
    if (localTrackedRepoKeys.has(repoKey)) continue;
    const parsed = parseRemoteFactoryProjectKey(`repo:${repoKey}`);
    if (!parsed) continue;
    const projectKey = buildRemoteFactoryProjectKey(parsed);
    if (!projectKey) continue;
    const tracked = tracking?.[projectKey] === true;
    // If a local untracked checkout already exists for this repo and the remote-only
    // key is NOT explicitly tracked, prefer the local checkout in the picker.
    if (localRepoKeys.has(repoKey) && !tracked) continue;

    const meta = peerMetaByRepoKey.get(repoKey);
    const peers = [...(peersByRepoKey.get(repoKey)?.values() ?? [])].sort((a, b) =>
      a.instanceId.localeCompare(b.instanceId),
    );
    const origin = meta?.origin ?? { owner: parsed.owner, repository: parsed.name };
    const label = meta?.label ?? origin.repository;

    remoteOptions.push({
      key: projectKey,
      label,
      path: "",
      remoteOnly: true,
      tracked,
      ...(!tracked ? { requiresRegistration: true as const } : {}),
      origin,
      repositoryKey: repoKey,
      repositoryKeys: [repoKey],
      ...(peers.length > 0 ? { peers } : {}),
      ...(meta?.lastActivityAt !== undefined ? { lastActivityAt: meta.lastActivityAt } : {}),
      ...(meta && meta.recentThreadCount > 0 ? { recentThreadCount: meta.recentThreadCount } : {}),
      ...(meta && meta.activeThreadCount > 0 ? { activeThreadCount: meta.activeThreadCount } : {}),
      ...(meta && meta.linkedPrCount > 0 ? { linkedPrCount: meta.linkedPrCount } : {}),
    });
  }

  const combined = [...enrichedLocal, ...remoteOptions];
  combined.sort((a, b) => compareFactoryProjectPriority(a, b, now));
  return combined;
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
  viewerContinuationPolicyByRepoKey?: ReadonlyMap<string, {
    autopilotMode: FactoryAutopilotMode;
    autoContinueAfterMerge: boolean;
  }>;
  now?: number;
}): FactoryLocalItem[] {
  const {
    items,
    instanceId,
    instanceLabel,
    peerStatus = "connected",
    viewerProjectsByRepoKey,
    viewerContinuationPolicyByRepoKey,
  } = params;
  const online = peerStatus === "connected";
  const now = params.now ?? Date.now();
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

    const viewerPolicy = peerStatus === "connected"
      ? viewerContinuationPolicyByRepoKey?.get(normalizedRepo)
      : undefined;
    const continuation = item.continuation
      ? applyViewerContinuationPolicy(
        peerStatus === "connected"
          ? item.continuation
          : { ...item.continuation, autoEligible: false },
        viewerPolicy,
      )
      : undefined;
    const disposition = continuation && continuation.autoEligible !== item.continuation?.autoEligible
      ? disposeLocalThread({
        plan: item.plan,
        autopilotMode: viewerPolicy?.autopilotMode ?? "off",
        headOid: item.headOid,
        agentRunning: peerStatus === "connected" && item.agentRunning,
        idleSinceAt: item.idleSinceAt,
        now,
        run: item.run,
        continuation,
      })
      : item.disposition;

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
      ...(continuation ? { continuation } : {}),
      disposition,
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
