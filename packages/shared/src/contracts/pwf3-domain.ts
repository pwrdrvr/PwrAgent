import type { AppServerBackendKind } from "./normalized-app-server";
import { buildThreadIdentityKey } from "./navigation";

// Thread-list anchor_id uses the same composite identity as navigation lookups.
export function threadListAnchor(backend: AppServerBackendKind, threadId: string) {
  return buildThreadIdentityKey(backend, threadId);
}

// Domain values before integer-key CBOR encoding. Revisions are binary, u64s bigint.
export type ThreadIndexRow = {
  threadId: string;
  parentThreadId?: string;
  rootThreadId: string;
  title: string;
  statusFlags: number;
  providerKind: number;
  attentionRank: bigint;
  updatedAtMs: bigint;
  primaryRepoKey?: string;
  linkedRepoCount: number;
  unreadCount: number;
  pendingRequestCount: number;
  prBadge?: number;
  queueDepth: number;
  linkOriginId?: string;
  rowRev: Uint8Array;
  backendId: AppServerBackendKind;
};

export const collectionNames = [
  "workspaceDirs", "workspaceBranches", "workspaceCommits", "threadQueue",
  "threadPrs", "threadSubagents", "threadAuditLogs", "scheduledActions",
  "threadTodos", "threadDependencies",
] as const;

export type CollectionManifest = Record<typeof collectionNames[number], {
  count: number;
  rev: Uint8Array;
}>;

export const inlineWorkspaceLimit = 16;

export type ThreadDetailHeader = {
  threadId: string;
  model?: string;
  executionMode?: string;
  providerSessionState?: string;
  activeLeaseId?: string;
  workspaceSummaryCount: number;
  workspaceSummaries: WorkspaceGitSummary[];
  collectionManifest: CollectionManifest;
};

export type WorkspaceGitSummary = {
  dirId: string;
  path: string;
  repoKey?: string;
  headBranch?: string;
  headShaShort?: string;
  gitFlags: number;
  ahead: number;
  behind: number;
  branchCount: number;
  commitCount: number;
  gitRev: Uint8Array;
};

export const BranchFlag = {
  LOCAL: 1 << 0,
  REMOTE: 1 << 1,
  BASE: 1 << 2,
  IN_USE: 1 << 3,
  HANDOFF_PINNED: 1 << 4,
} as const;

export type BranchEntry = {
  name: string;
  flags: number;
  lastCommitAtMs?: bigint;
};

export type PeerDirectoryEntry = {
  desktop?: import("./pwf3-registry").DirectoryMetadata;
  peerId: string;
  displayName: string;
  coreFeatures: bigint;
  domainProfiles: ReadonlyMap<number, number>;
  statusFlags: number;
};

export type PeerDirDelta = {
  epoch: bigint;
  baseSeq: bigint;
  newSeq: bigint;
  upserts: PeerDirectoryEntry[];
  removes: string[];
};

// Navigation detail_code scoped to ERR_OVERLOADED_BUSY.
export const retainedPageBudgetDetail = 1;
