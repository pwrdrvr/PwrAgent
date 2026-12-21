import { isDeepStrictEqual } from "node:util";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import type { NavigationDirectoryGitStatus, NavigationGitBranchDetail } from "@pwragent/shared/contracts/navigation";
import {
  BranchFlag, collectionNames, inlineWorkspaceLimit,
  type BranchEntry, type CollectionManifest, type PeerDirectoryEntry,
  type PeerDirDelta, type ThreadDetailHeader, type ThreadIndexRow, type WorkspaceGitSummary,
} from "@pwragent/shared/contracts/pwf3-domain";

function unsigned(value: number, max = 65535): number {
  if (!Number.isInteger(value) || value < 0 || value > max) throw new RangeError("Invalid unsigned field");
  return value;
}

function u64(value: bigint): bigint {
  if (value < 0n || value > 0xffffffffffffffffn) throw new RangeError("Invalid u64");
  return value;
}

function revision(bytes: Uint8Array, length = 16): Uint8Array {
  if (bytes.length !== length) throw new RangeError("Invalid revision length");
  return bytes;
}

// The owner supplies rank, badges, provider code and the normalized timestamp.
export function projectThreadIndexRow(
  thread: Pick<AppServerThreadSummary, "id" | "title" | "linkedDirectories" | "source">,
  meta: Omit<ThreadIndexRow, "threadId" | "title" | "linkedRepoCount" | "backendId">,
): ThreadIndexRow {
  return {
    threadId: thread.id,
    title: thread.title,
    linkedRepoCount: unsigned(thread.linkedDirectories.length),
    parentThreadId: meta.parentThreadId,
    rootThreadId: meta.rootThreadId,
    statusFlags: unsigned(meta.statusFlags, 0xffffffff),
    providerKind: unsigned(meta.providerKind, 255),
    attentionRank: u64(meta.attentionRank),
    updatedAtMs: u64(meta.updatedAtMs),
    primaryRepoKey: meta.primaryRepoKey,
    unreadCount: unsigned(meta.unreadCount),
    pendingRequestCount: unsigned(meta.pendingRequestCount),
    prBadge: meta.prBadge,
    queueDepth: unsigned(meta.queueDepth),
    linkOriginId: meta.linkOriginId,
    rowRev: revision(meta.rowRev),
    backendId: thread.source,
  };
}

export function projectThreadDetailHeader(
  thread: Pick<AppServerThreadSummary, "id" | "model" | "executionMode">,
  summaries: readonly WorkspaceGitSummary[],
  manifest: CollectionManifest,
  runtime: Pick<ThreadDetailHeader, "providerSessionState" | "activeLeaseId"> = {},
): ThreadDetailHeader {
  const collectionManifest = {} as CollectionManifest;
  for (const key of collectionNames) {
    const { count, rev } = manifest[key];
    collectionManifest[key] = { count: unsigned(count, 0xffffffff), rev: revision(rev, 32) };
  }
  if (manifest.workspaceDirs.count !== summaries.length) throw new RangeError("Workspace count mismatch");
  return {
    threadId: thread.id,
    model: thread.model,
    executionMode: thread.executionMode,
    providerSessionState: runtime.providerSessionState,
    activeLeaseId: runtime.activeLeaseId,
    workspaceSummaryCount: unsigned(summaries.length),
    workspaceSummaries: summaries.slice(0, inlineWorkspaceLimit).map(compactWorkspace),
    collectionManifest,
  };
}

function compactWorkspace(value: WorkspaceGitSummary): WorkspaceGitSummary {
  const { dirId, path, repoKey, headBranch, headShaShort, gitFlags, ahead, behind,
    branchCount, commitCount, gitRev } = value;
  return {
    dirId, path, repoKey, headBranch, headShaShort, gitFlags: unsigned(gitFlags),
    ahead: unsigned(ahead), behind: unsigned(behind), branchCount: unsigned(branchCount),
    commitCount: unsigned(commitCount), gitRev: revision(gitRev),
  };
}

const nameLists = [
  "branches", "localBranches", "remoteBranches", "recentBranches", "allBranches",
  "baseBranches", "handoffBranches",
] as const;
const detailLists = ["branchDetails", "baseBranchDetails"] as const;
type Names = typeof nameLists[number];
type Details = typeof detailLists[number];
type BranchLists = Partial<Record<Names, readonly string[]> & Record<Details, readonly NavigationGitBranchDetail[]>>;

export function projectWorkspaceGitSummary(
  git: NavigationDirectoryGitStatus & BranchLists,
  meta: Pick<WorkspaceGitSummary, "dirId" | "path" | "gitFlags" | "gitRev" | "headShaShort">,
): WorkspaceGitSummary {
  const names = new Set<string>();
  for (const key of nameLists) for (const name of git[key] ?? []) names.add(name);
  for (const key of detailLists) for (const detail of git[key] ?? []) names.add(detail.name);
  return compactWorkspace({
    dirId: meta.dirId,
    path: meta.path,
    repoKey: git.originRepository,
    headBranch: git.currentBranch,
    headShaShort: meta.headShaShort ?? git.recentCommits?.[0]?.shortSha,
    gitFlags: unsigned(meta.gitFlags) | (git.upstreamBranch ? 16 : 0),
    ahead: git.ahead ?? 0,
    behind: git.behind ?? 0,
    branchCount: names.size,
    commitCount: git.recentCommits?.length ?? 0,
    gitRev: meta.gitRev,
  });
}

// Only entries cross the wire. Independent order, repetitions, absent lists and
// conflicting detail observations cannot be recovered from a five-bit mask.
type BranchProjection = {
  entries: BranchEntry[];
  order: Partial<Record<Names, number[]>>;
  details: Partial<Record<Details, (Omit<NavigationGitBranchDetail, "name"> & { index: number })[]>>;
};

// Git caps the local and combined inventories separately. For base-only refs,
// supply LOCAL/REMOTE flags from full refnames or an exhaustive remoteBranches list.
export function projectBranches(input: BranchLists, flags: ReadonlyMap<string, number> = new Map()): BranchProjection {
  const entries: BranchEntry[] = [];
  const indexes = new Map<string, number>();
  const order: BranchProjection["order"] = {};
  const details: BranchProjection["details"] = {};
  function add(name: string, bits: number): number {
    let index = indexes.get(name);
    if (index === undefined) {
      index = entries.length;
      indexes.set(name, index);
      entries.push({ name, flags: unsigned(flags.get(name) ?? 0, 31) });
    }
    entries[index].flags |= bits;
    return index;
  }
  const membership: Partial<Record<Names, number>> = {
    branches: input.localBranches === undefined ? BranchFlag.LOCAL : 0,
    localBranches: BranchFlag.LOCAL,
    remoteBranches: BranchFlag.REMOTE,
    baseBranches: BranchFlag.BASE,
    handoffBranches: BranchFlag.HANDOFF_PINNED,
  };
  for (const key of nameLists) {
    const list = input[key];
    if (list) order[key] = list.map((name) => add(name, membership[key] ?? 0));
  }
  for (const key of detailLists) {
    const list = input[key];
    if (!list) continue;
    details[key] = list.map(({ name, ...detail }) => {
      const index = add(name, (key === "branchDetails" ? BranchFlag.LOCAL : BranchFlag.BASE)
        | (detail.inUse ? BranchFlag.IN_USE : 0));
      if (detail.lastCommitAt !== undefined) {
        const ms = u64(BigInt(detail.lastCommitAt) * 1000n);
        const entry = entries[index];
        if (ms > (entry.lastCommitAtMs ?? -1n)) entry.lastCommitAtMs = ms;
      }
      return { index, ...detail };
    });
  }
  for (const entry of entries) {
    if ((entry.flags & BranchFlag.BASE) && !(entry.flags & (BranchFlag.LOCAL | BranchFlag.REMOTE))) {
      if (input.remoteBranches === undefined) throw new RangeError("Missing base ref classification");
      entry.flags |= BranchFlag.LOCAL;
    }
  }
  return { entries, order, details };
}

export function restoreBranches({ entries, order, details }: BranchProjection): BranchLists {
  const result: BranchLists = {};
  for (const key of nameLists) {
    if (order[key]) result[key] = order[key].map((index) => entries[index].name);
  }
  for (const key of detailLists) {
    if (details[key]) result[key] = details[key].map(({ index, ...detail }) => ({
      name: entries[index].name, ...detail,
    }));
  }
  return result;
}

export function buildPeerDirDelta(
  previous: readonly PeerDirectoryEntry[],
  current: readonly PeerDirectoryEntry[],
  cursor: Pick<PeerDirDelta, "epoch" | "baseSeq" | "newSeq">,
): PeerDirDelta {
  const { epoch, baseSeq, newSeq } = cursor;
  if (newSeq <= baseSeq) throw new RangeError("Directory sequence must advance");
  const remaining = new Map(previous.map((peer) => [peer.peerId, peer]));
  const upserts: PeerDirectoryEntry[] = [];
  for (const { peerId, displayName, coreFeatures, domainProfiles, statusFlags, desktop } of current) {
    const old = remaining.get(peerId);
    remaining.delete(peerId);
    let profilesChanged = old?.domainProfiles.size !== domainProfiles.size;
    for (const [id, version] of domainProfiles) {
      unsigned(id);
      unsigned(version);
      if (old?.domainProfiles.get(id) !== version) profilesChanged = true;
    }
    if (!old || old.displayName !== displayName || old.coreFeatures !== coreFeatures
      || old.statusFlags !== statusFlags || profilesChanged || !isDeepStrictEqual(old.desktop, desktop)) {
      upserts.push({
        peerId, displayName, coreFeatures: u64(coreFeatures),
        domainProfiles: new Map(domainProfiles), statusFlags: unsigned(statusFlags),
        ...(desktop && { desktop: structuredClone(desktop) }),
      });
    }
  }
  return {
    epoch: u64(epoch), baseSeq: u64(baseSeq), newSeq: u64(newSeq),
    upserts, removes: [...remaining.keys()],
  };
}
