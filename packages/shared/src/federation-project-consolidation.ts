import type {
  DirectorySummaryKind,
  NavigationCounts,
  NavigationDirectoryGitStatus,
  NavigationDirectoryRow,
} from "./contracts/navigation";
import {
  directoryIdentityNames,
  findPeerCounterpartDirectory,
  type ProjectIdentity,
} from "./federation-project-match";

/**
 * N-way project consolidation across every reachable machine in the federation,
 * strictly reusing the pairwise project-identity rules in
 * `federation-project-match.ts`.
 *
 * Rules:
 * 1. Origin first: equal `repositoryKey` (`host/owner/repo`) merges regardless
 *    of local folder name or OS path.
 * 2. Shared fetch remote: intersecting `repositoryKeys` merges (e.g. fork and
 *    upstream).
 * 3. Two known repositories without a shared remote NEVER merge, even
 *    transitively through a name-only checkout.
 * 4. Name fallback (`directoryIdentityNames`) applies only when either side has
 *    no repository metadata, attaching to the first matching group in machine
 *    order without bridging two incompatible repository groups.
 * 5. Workspaces merge into one `Workspaces` group; unlinked rows merge into
 *    one unlinked group.
 * 6. `localAvailability: "unconfigured"` placeholders never seed a standalone
 *    group when a real checkout exists; unavailable checkouts lose to healthy
 *    ones when choosing counterpart rows.
 */

export type ConsolidatedProjectMatchReason =
  | "origin"
  | "remote"
  | "name"
  | "workspace"
  | "unlinked"
  | "primary";

export type ConsolidatedProjectOwnerInput = {
  instanceId: string;
  isLocal?: boolean;
  /** Latest activity timestamp known for threads in this directory (for label tie-breaking). */
  latestActivityAtByKey?: ReadonlyMap<string, number>;
  directories: readonly NavigationDirectoryRow[];
};

export type ConsolidatedProjectMember = {
  instanceId: string;
  isLocal: boolean;
  directoryKey: string;
  label: string;
  path?: string;
  checkoutPaths?: readonly string[];
  repositoryKey?: string;
  repositoryKeys?: readonly string[];
  matchReason: ConsolidatedProjectMatchReason;
  matchedRemote?: string;
  row: NavigationDirectoryRow;
};

export type ConsolidatedProjectGroup = {
  /** Stable key for React/navigation state in All Machines windows. */
  groupKey: string;
  kind: DirectorySummaryKind;
  /** Primary display label (local checkout label if present, else most active/first). */
  label: string;
  /** Disambiguator when two groups share the same display label (e.g. `pwrdrvr/`). */
  disambiguator?: string;
  /** Canonical origin repository key when known. */
  repositoryKey?: string;
  /** Union of all configured fetch remote keys across members. */
  repositoryKeys: string[];
  /** Per-owner checkouts folded into this consolidated project, in owner order. */
  members: ConsolidatedProjectMember[];
  /** Distinct owning instance IDs contributing to this group, in owner order. */
  instanceIds: string[];
  /** Sum of owner-reported counts across all members. */
  counts: NavigationCounts;
  /** Sum of `threadFilterMatchCount` across members when filtered; undefined if no owner reported one. */
  threadFilterMatchCount?: number;
  /** True when at least one member has a local configured checkout. */
  hasLocalCheckout: boolean;
  /** Local directory key when this group includes a local checkout. */
  localDirectoryKey?: string;
  /** Latest activity timestamp observed across members. */
  latestActivityAt: number;
};

type WorkingGroup = {
  orderIndex: number;
  kind: DirectorySummaryKind;
  members: ConsolidatedProjectMember[];
  memberActivityAt: Map<ConsolidatedProjectMember, number>;
  /** All normalized repository identities present across members with repo metadata. */
  repoSet: Set<string>;
  /** All primary origin keys present across members. */
  originSet: Set<string>;
  /** All normalized directory identity names across members. */
  nameSet: Set<string>;
  /** Whether any member has non-empty repository metadata. */
  hasRepositoryMetadata: boolean;
  latestActivityAt: number;
};

function normalizeRepo(value: string | undefined): string | undefined {
  const trimmed = value?.trim().toLowerCase();
  return trimmed || undefined;
}

function rowRepositoryKeys(row: NavigationDirectoryRow): string[] {
  const origin = normalizeRepo(row.repositoryKey);
  const remotes = (row.repositoryKeys ?? [])
    .map(normalizeRepo)
    .filter((value): value is string => Boolean(value));
  return [...new Set([...(origin ? [origin] : []), ...remotes])];
}

function rowOriginKey(row: NavigationDirectoryRow): string | undefined {
  return normalizeRepo(row.repositoryKey);
}

function isUnavailableRow(row: NavigationDirectoryRow): boolean {
  const gitStatus: Pick<NavigationDirectoryGitStatus, "syncState" | "directoryMissing"> | undefined = row.gitStatus;
  return gitStatus?.directoryMissing === true || gitStatus?.syncState === "status-unavailable";
}

function toProjectIdentity(row: NavigationDirectoryRow): ProjectIdentity {
  const origin = rowOriginKey(row);
  const keys = rowRepositoryKeys(row);
  return {
    kind: row.kind,
    label: row.label,
    path: row.path,
    checkoutPaths: row.checkoutPaths,
    ...(origin ? { repositoryKey: origin } : {}),
    ...(keys.length ? { repositoryKeys: keys } : {}),
  };
}

function repositoryOwnerSegment(repoKey: string | undefined): string | undefined {
  if (!repoKey) return undefined;
  const segments = repoKey.split("/").filter(Boolean);
  if (segments.length >= 3) {
    return `${segments[segments.length - 2]}/`;
  }
  if (segments.length === 2) {
    return `${segments[0]}/`;
  }
  return undefined;
}

function repositoryHostOwnerSegment(repoKey: string | undefined): string | undefined {
  if (!repoKey) return undefined;
  const segments = repoKey.split("/").filter(Boolean);
  if (segments.length >= 3) {
    return `${segments[0]}/${segments[segments.length - 2]}/`;
  }
  return repositoryOwnerSegment(repoKey);
}

function repositoryNameSegment(repoKey: string | undefined): string | undefined {
  if (!repoKey) return undefined;
  const segments = repoKey.split("/").filter(Boolean);
  return segments[segments.length - 1] || undefined;
}

function addCounts(target: NavigationCounts, incoming: NavigationCounts, isLocal: boolean): void {
  target.total += incoming.total;
  target.active += incoming.active;
  const incomingRemoteActive = isLocal ? (incoming.activeRemote ?? 0) : incoming.active;
  if (incomingRemoteActive > 0) {
    target.activeRemote = (target.activeRemote ?? 0) + incomingRemoteActive;
  }
  if (incoming.pinned !== undefined) {
    target.pinned = (target.pinned ?? 0) + incoming.pinned;
  }
  target.unread += incoming.unread;
  target.review += incoming.review;
  for (const key of [
    "approval",
    "input",
    "question",
    "failed",
    "held",
    "delivery",
    "blocked",
    "waiting",
  ] as const) {
    const value = incoming[key];
    if (value && value > 0) {
      target[key] = (target[key] ?? 0) + value;
    }
  }
}

function emptyCounts(): NavigationCounts {
  return { total: 0, active: 0, unread: 0, review: 0 };
}

function addMemberToGroup(
  group: WorkingGroup,
  member: ConsolidatedProjectMember,
  activityAt: number,
  indexes: GroupIndexes,
): void {
  group.members.push(member);
  group.memberActivityAt.set(member, activityAt);
  const origin = rowOriginKey(member.row);
  if (origin) {
    group.originSet.add(origin);
    if (!indexes.byOrigin.has(origin)) {
      indexes.byOrigin.set(origin, group);
    }
  }
  for (const repo of rowRepositoryKeys(member.row)) {
    group.repoSet.add(repo);
    group.hasRepositoryMetadata = true;
    if (!indexes.byRemote.has(repo)) {
      indexes.byRemote.set(repo, group);
    }
  }
  for (const name of directoryIdentityNames(member.row)) {
    if (!group.nameSet.has(name)) {
      group.nameSet.add(name);
      const bucket = indexes.byName.get(name);
      if (bucket) {
        bucket.push(group);
      } else {
        indexes.byName.set(name, [group]);
      }
    }
  }
  if (activityAt > group.latestActivityAt) {
    group.latestActivityAt = activityAt;
  }
}

type GroupIndexes = {
  workspace?: WorkingGroup;
  unlinked?: WorkingGroup;
  byOrigin: Map<string, WorkingGroup>;
  byRemote: Map<string, WorkingGroup>;
  byName: Map<string, WorkingGroup[]>;
};

function computeGroupKey(group: WorkingGroup): string {
  if (group.kind === "workspace") return "consolidated:workspace";
  if (group.kind === "unlinked") return "consolidated:unlinked";
  const localOrigin = group.members.find((m) => m.isLocal && m.repositoryKey)?.repositoryKey;
  if (localOrigin) return `consolidated:repo:${localOrigin.toLowerCase()}`;
  const firstOrigin = [...group.originSet].sort()[0];
  if (firstOrigin) return `consolidated:repo:${firstOrigin}`;
  const firstRemote = [...group.repoSet].sort()[0];
  if (firstRemote) return `consolidated:repo:${firstRemote}`;
  const primaryLabel = chooseGroupLabel(group).trim().toLowerCase();
  return `consolidated:name:${encodeURIComponent(primaryLabel || group.members[0]!.directoryKey)}`;
}

function chooseGroupLabel(group: WorkingGroup): string {
  if (group.kind === "workspace") {
    return group.members.find((m) => m.isLocal)?.label ?? group.members[0]?.label ?? "Workspaces";
  }
  if (group.kind === "unlinked") {
    return group.members.find((m) => m.isLocal)?.label ?? group.members[0]?.label ?? "No linked directory";
  }
  const localHealthy = group.members.find(
    (m) => m.isLocal && m.row.localAvailability !== "unconfigured" && !isUnavailableRow(m.row),
  );
  if (localHealthy?.label.trim()) return localHealthy.label.trim();
  const localAny = group.members.find((m) => m.isLocal && m.label.trim());
  if (localAny?.label.trim()) return localAny.label.trim();
  // SPEC §1.8: otherwise the label of the most recently active machine's healthy checkout.
  const healthyMembers = group.members.filter(
    (m) => m.row.localAvailability !== "unconfigured" && !isUnavailableRow(m.row) && m.label.trim(),
  );
  if (healthyMembers.length > 0) {
    let best = healthyMembers[0]!;
    let bestActivity = group.memberActivityAt.get(best) ?? 0;
    for (let i = 1; i < healthyMembers.length; i += 1) {
      const candidate = healthyMembers[i]!;
      const candidateActivity = group.memberActivityAt.get(candidate) ?? 0;
      if (candidateActivity > bestActivity) {
        best = candidate;
        bestActivity = candidateActivity;
      }
    }
    return best.label.trim();
  }
  const firstLabel = group.members.find((m) => m.label.trim())?.label.trim();
  if (firstLabel) return firstLabel;
  const repoName = repositoryNameSegment([...group.originSet][0] ?? [...group.repoSet][0]);
  return repoName ?? group.members[0]?.directoryKey ?? "Project";
}

/**
 * Consolidate directory rows across all owners (pass local first, then peers
 * in `orderPeersForMenu` order).
 *
 * Two-pass seeding ensures real configured checkouts seed groups before
 * unconfigured placeholder rows (Rule 6), and repository-identified checkouts
 * seed before name-only checkouts so name-only rows attach cleanly without
 * causing order-dependent transitive bridging across two distinct repositories.
 */
export function consolidateFederationProjects(
  owners: readonly ConsolidatedProjectOwnerInput[],
  options?: { stats?: { groupChecks: number } },
): ConsolidatedProjectGroup[] {
  type StagedEntry = {
    ownerIndex: number;
    rowIndex: number;
    instanceId: string;
    isLocal: boolean;
    row: NavigationDirectoryRow;
    activityAt: number;
    isPlaceholder: boolean;
    isUnavailable: boolean;
    hasRepo: boolean;
  };

  const staged: StagedEntry[] = [];
  owners.forEach((owner, ownerIndex) => {
    owner.directories.forEach((row, rowIndex) => {
      const repos = rowRepositoryKeys(row);
      staged.push({
        ownerIndex,
        rowIndex,
        instanceId: owner.instanceId,
        isLocal: Boolean(owner.isLocal),
        row,
        activityAt: owner.latestActivityAtByKey?.get(row.key) ?? 0,
        isPlaceholder: row.localAvailability === "unconfigured",
        isUnavailable: isUnavailableRow(row),
        hasRepo: repos.length > 0,
      });
    });
  });

  // Process configured real checkouts with repo metadata first, then configured
  // name-only checkouts, then unavailable checkouts, then unconfigured
  // placeholders — preserving owner order within each tier.
  const ordered = [...staged].sort((left, right) => {
    const tier = (entry: StagedEntry): number => {
      if (entry.isPlaceholder) return 3;
      if (entry.isUnavailable) return 2;
      if (entry.hasRepo) return 0;
      return 1;
    };
    const tierDiff = tier(left) - tier(right);
    if (tierDiff !== 0) return tierDiff;
    if (left.ownerIndex !== right.ownerIndex) return left.ownerIndex - right.ownerIndex;
    return left.rowIndex - right.rowIndex;
  });

  const groups: WorkingGroup[] = [];
  const indexes: GroupIndexes = {
    byOrigin: new Map(),
    byRemote: new Map(),
    byName: new Map(),
  };

  for (const entry of ordered) {
    const { row, instanceId, isLocal, activityAt } = entry;
    const origin = rowOriginKey(row);
    const repos = rowRepositoryKeys(row);

    // Indexed O(1)/O(k) candidate lookup preserving exact Rule 1 -> 2 -> 3 -> 4 -> 5 priority.
    let matchedGroup: WorkingGroup | undefined;
    let matchedInfo: { reason: ConsolidatedProjectMatchReason; matchedRemote?: string } | undefined;

    if (row.kind === "workspace") {
      if (indexes.workspace) {
        if (options?.stats) options.stats.groupChecks += 1;
        matchedGroup = indexes.workspace;
        matchedInfo = { reason: "workspace" };
      }
    } else if (row.kind === "unlinked") {
      if (indexes.unlinked) {
        if (options?.stats) options.stats.groupChecks += 1;
        matchedGroup = indexes.unlinked;
        matchedInfo = { reason: "unlinked" };
      }
    } else {
      // Rule 1: exact origin match
      if (origin) {
        const originHit = indexes.byOrigin.get(origin);
        if (originHit) {
          if (options?.stats) options.stats.groupChecks += 1;
          matchedGroup = originHit;
          matchedInfo = { reason: "origin", matchedRemote: origin };
        }
      }

      // Rule 2: shared fetch remote intersection
      if (!matchedGroup && repos.length > 0) {
        for (const repo of repos) {
          const remoteHit = indexes.byRemote.get(repo);
          if (remoteHit) {
            if (options?.stats) options.stats.groupChecks += 1;
            matchedGroup = remoteHit;
            matchedInfo = { reason: "remote", matchedRemote: repo };
            break;
          }
        }
      }

      // Rule 4 (with strict Rule 3 non-bridging): name fallback only when either
      // this row or the candidate group has no repository metadata.
      if (!matchedGroup) {
        const names = directoryIdentityNames(row);
        let bestCandidate: WorkingGroup | undefined;
        const checked = new Set<WorkingGroup>();
        for (const name of names) {
          const bucket = indexes.byName.get(name);
          if (!bucket) continue;
          for (const candidate of bucket) {
            if (checked.has(candidate)) continue;
            checked.add(candidate);
            if (options?.stats) options.stats.groupChecks += 1;
            // Rule 3: two known repositories with no shared remote NEVER merge by name.
            if (repos.length > 0 && candidate.hasRepositoryMetadata) continue;
            if (candidate.kind !== row.kind) continue;
            if (!bestCandidate || candidate.orderIndex < bestCandidate.orderIndex) {
              bestCandidate = candidate;
            }
          }
        }
        if (bestCandidate) {
          // Verify against pairwise helper when healthy candidates exist to guarantee parity.
          const rowIdentity = toProjectIdentity(row);
          const groupCandidates = bestCandidate.members.map((member) => ({
            ...toProjectIdentity(member.row),
            localAvailability: member.row.localAvailability,
            gitStatus: member.row.gitStatus,
          }));
          const pairwiseHit = findPeerCounterpartDirectory(rowIdentity, groupCandidates);
          if (pairwiseHit || repos.length === 0 || !bestCandidate.hasRepositoryMetadata) {
            matchedGroup = bestCandidate;
            matchedInfo = { reason: "name" };
          }
        }
      }
    }

    if (matchedGroup && matchedInfo) {
      addMemberToGroup(
        matchedGroup,
        {
          instanceId,
          isLocal,
          directoryKey: row.key,
          label: row.label,
          path: row.path,
          checkoutPaths: row.checkoutPaths,
          ...(origin ? { repositoryKey: origin } : {}),
          ...(repos.length ? { repositoryKeys: repos } : {}),
          matchReason: matchedInfo.reason,
          ...(matchedInfo.matchedRemote ? { matchedRemote: matchedInfo.matchedRemote } : {}),
          row,
        },
        activityAt,
        indexes,
      );
      continue;
    }

    // Rule 6 (SPEC §1.8): unconfigured placeholders never seed a standalone group.
    if (entry.isPlaceholder && row.kind === "directory") {
      continue;
    }

    const group: WorkingGroup = {
      orderIndex: groups.length,
      kind: row.kind,
      members: [],
      memberActivityAt: new Map(),
      repoSet: new Set<string>(),
      originSet: new Set<string>(),
      nameSet: new Set<string>(),
      hasRepositoryMetadata: false,
      latestActivityAt: activityAt,
    };
    addMemberToGroup(
      group,
      {
        instanceId,
        isLocal,
        directoryKey: row.key,
        label: row.label,
        path: row.path,
        checkoutPaths: row.checkoutPaths,
        ...(origin ? { repositoryKey: origin } : {}),
        ...(repos.length ? { repositoryKeys: repos } : {}),
        matchReason: row.kind === "workspace"
          ? "workspace"
          : row.kind === "unlinked"
            ? "unlinked"
            : "primary",
        row,
      },
      activityAt,
      indexes,
    );
    groups.push(group);
    if (row.kind === "workspace") indexes.workspace = group;
    if (row.kind === "unlinked") indexes.unlinked = group;
  }

  // Sort members inside each group back into owner order (local first, then peers).
  const ownerOrder = new Map(owners.map((owner, index) => [owner.instanceId, index]));

  const built: ConsolidatedProjectGroup[] = groups.map((group) => {
    const members = [...group.members].sort((left, right) => {
      const leftOrder = ownerOrder.get(left.instanceId) ?? Number.MAX_SAFE_INTEGER;
      const rightOrder = ownerOrder.get(right.instanceId) ?? Number.MAX_SAFE_INTEGER;
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
      return left.directoryKey.localeCompare(right.directoryKey);
    });
    const counts = emptyCounts();
    let hasFilterCount = false;
    let totalFilterMatches = 0;
    for (const member of members) {
      addCounts(counts, member.row.counts, member.isLocal);
      if (member.row.threadFilterMatchCount !== undefined) {
        hasFilterCount = true;
        totalFilterMatches += member.row.threadFilterMatchCount;
      }
    }
    const localMember = members.find((m) => m.isLocal && m.row.localAvailability !== "unconfigured")
      ?? members.find((m) => m.isLocal);
    const canonicalOrigin = localMember?.repositoryKey
      ?? [...group.originSet].sort()[0]
      ?? undefined;
    const instanceIds = [...new Set(members.map((m) => m.instanceId))];
    return {
      groupKey: computeGroupKey(group),
      kind: group.kind,
      label: chooseGroupLabel(group),
      ...(canonicalOrigin ? { repositoryKey: canonicalOrigin } : {}),
      repositoryKeys: [...group.repoSet].sort(),
      members,
      instanceIds,
      counts,
      ...(hasFilterCount ? { threadFilterMatchCount: totalFilterMatches } : {}),
      hasLocalCheckout: Boolean(localMember && localMember.row.localAvailability !== "unconfigured"),
      ...(localMember ? { localDirectoryKey: localMember.directoryKey } : {}),
      latestActivityAt: group.latestActivityAt,
    };
  });

  // Disambiguate groups that share the same case-insensitive label (e.g.
  // `pwrdrvr/scripts` vs `huntharo/scripts` -> `pwrdrvr/` and `huntharo/`).
  const byLabel = new Map<string, ConsolidatedProjectGroup[]>();
  for (const group of built) {
    if (group.kind !== "directory") continue;
    const key = group.label.trim().toLowerCase();
    const list = byLabel.get(key);
    if (list) list.push(group);
    else byLabel.set(key, [group]);
  }
  for (const duplicates of byLabel.values()) {
    if (duplicates.length <= 1) continue;
    const ownerCounts = new Map<string, number>();
    for (const group of duplicates) {
      const ownerSeg = repositoryOwnerSegment(group.repositoryKey ?? group.repositoryKeys[0]);
      if (ownerSeg) {
        ownerCounts.set(ownerSeg, (ownerCounts.get(ownerSeg) ?? 0) + 1);
      }
    }
    for (const group of duplicates) {
      const repoKey = group.repositoryKey ?? group.repositoryKeys[0];
      const ownerSeg = repositoryOwnerSegment(repoKey);
      if (!ownerSeg) continue;
      group.disambiguator = (ownerCounts.get(ownerSeg) ?? 0) > 1
        ? repositoryHostOwnerSegment(repoKey)
        : ownerSeg;
    }
  }

  // Order: local directory order first (following local owner's row index), then
  // peer-only groups by most recent activity descending, then label; Workspaces
  // and unlinked keep their kind bucket at the end if not ordered locally.
  const localIndexByKey = new Map<string, number>();
  const localOwner = owners.find((owner) => owner.isLocal);
  localOwner?.directories.forEach((row, index) => {
    if (!localIndexByKey.has(row.key)) localIndexByKey.set(row.key, index);
  });

  built.sort((left, right) => {
    const leftLocalIdx = left.localDirectoryKey !== undefined
      ? localIndexByKey.get(left.localDirectoryKey)
      : undefined;
    const rightLocalIdx = right.localDirectoryKey !== undefined
      ? localIndexByKey.get(right.localDirectoryKey)
      : undefined;
    if (leftLocalIdx !== undefined && rightLocalIdx !== undefined) {
      return leftLocalIdx - rightLocalIdx;
    }
    if (leftLocalIdx !== undefined) return -1;
    if (rightLocalIdx !== undefined) return 1;
    const kindRank = (kind: DirectorySummaryKind): number =>
      kind === "directory" ? 0 : kind === "workspace" ? 1 : 2;
    const kindDiff = kindRank(left.kind) - kindRank(right.kind);
    if (kindDiff !== 0) return kindDiff;
    if (left.latestActivityAt !== right.latestActivityAt) {
      return right.latestActivityAt - left.latestActivityAt;
    }
    return left.label.localeCompare(right.label) || left.groupKey.localeCompare(right.groupKey);
  });

  // Guarantee unique groupKeys even when two name-only groups collide.
  const seenKeys = new Set<string>();
  for (const group of built) {
    if (!seenKeys.has(group.groupKey)) {
      seenKeys.add(group.groupKey);
      continue;
    }
    let suffix = 2;
    while (seenKeys.has(`${group.groupKey}#${suffix}`)) suffix += 1;
    group.groupKey = `${group.groupKey}#${suffix}`;
    seenKeys.add(group.groupKey);
  }

  return built;
}
