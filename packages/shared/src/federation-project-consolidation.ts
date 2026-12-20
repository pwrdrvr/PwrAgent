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
  kind: DirectorySummaryKind;
  members: ConsolidatedProjectMember[];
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

function repositoryNameSegment(repoKey: string | undefined): string | undefined {
  if (!repoKey) return undefined;
  const segments = repoKey.split("/").filter(Boolean);
  return segments[segments.length - 1] || undefined;
}

function addCounts(target: NavigationCounts, incoming: NavigationCounts): void {
  target.total += incoming.total;
  target.active += incoming.active;
  if (incoming.activeRemote !== undefined) {
    target.activeRemote = (target.activeRemote ?? 0) + incoming.activeRemote;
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

/**
 * Determine whether a candidate directory row can join `group`, returning the
 * match reason and matched remote if compatible, or `undefined` if not.
 *
 * Enforces Rule 3 strictly: if both the candidate and the group have known
 * repository identities and they share NO remote, they never match — even if
 * the group also absorbed a name-only member earlier.
 */
function matchRowToGroup(
  row: NavigationDirectoryRow,
  group: WorkingGroup,
): { reason: ConsolidatedProjectMatchReason; matchedRemote?: string } | undefined {
  if (row.kind !== group.kind) return undefined;
  if (row.kind === "workspace") return { reason: "workspace" };
  if (row.kind === "unlinked") return { reason: "unlinked" };

  const rowOrigin = rowOriginKey(row);
  const rowRepos = rowRepositoryKeys(row);

  // Rule 1: exact origin repositoryKey match
  if (rowOrigin && group.originSet.has(rowOrigin)) {
    return { reason: "origin", matchedRemote: rowOrigin };
  }

  // Rule 2: shared fetch remote intersection
  if (rowRepos.length > 0 && group.hasRepositoryMetadata) {
    const shared = rowRepos.find((repo) => group.repoSet.has(repo));
    if (shared) {
      return { reason: "remote", matchedRemote: shared };
    }
    // Rule 3: two known repositories with no shared remote NEVER merge by name.
    return undefined;
  }

  // Rule 4: name fallback only when either side lacks repository metadata.
  // Use `findPeerCounterpartDirectory` against the group's members (excluding
  // unavailable/unconfigured rows when healthy ones exist) to stay 100% aligned
  // with `federation-project-match.ts`.
  const rowIdentity = toProjectIdentity(row);
  const groupCandidates = group.members.map((member) => ({
    ...toProjectIdentity(member.row),
    localAvailability: member.row.localAvailability,
    gitStatus: member.row.gitStatus,
  }));
  const matched = findPeerCounterpartDirectory(rowIdentity, groupCandidates);
  if (matched) {
    return { reason: "name" };
  }
  // Also check symmetric direction when the existing group member was unconfigured
  // or when the candidate has metadata and the group is name-only.
  const rowNames = directoryIdentityNames(row);
  if (rowNames.some((name) => group.nameSet.has(name))) {
    // Only merge if one side genuinely has no repository metadata.
    if (rowRepos.length === 0 || !group.hasRepositoryMetadata) {
      return { reason: "name" };
    }
  }
  return undefined;
}

function addMemberToGroup(
  group: WorkingGroup,
  member: ConsolidatedProjectMember,
  activityAt: number,
): void {
  group.members.push(member);
  const origin = rowOriginKey(member.row);
  if (origin) group.originSet.add(origin);
  for (const repo of rowRepositoryKeys(member.row)) {
    group.repoSet.add(repo);
    group.hasRepositoryMetadata = true;
  }
  for (const name of directoryIdentityNames(member.row)) {
    group.nameSet.add(name);
  }
  if (activityAt > group.latestActivityAt) {
    group.latestActivityAt = activityAt;
  }
}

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
  const healthy = group.members.find(
    (m) => m.row.localAvailability !== "unconfigured" && !isUnavailableRow(m.row) && m.label.trim(),
  );
  if (healthy?.label.trim()) return healthy.label.trim();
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

  for (const entry of ordered) {
    const { row, instanceId, isLocal, activityAt } = entry;
    const origin = rowOriginKey(row);
    const repos = rowRepositoryKeys(row);

    // Search for compatible existing groups.
    let matchedGroup: WorkingGroup | undefined;
    let matchedInfo: { reason: ConsolidatedProjectMatchReason; matchedRemote?: string } | undefined;

    // Prefer origin match over remote match over name match.
    for (const candidateReason of ["workspace", "unlinked", "origin", "remote", "name"] as const) {
      for (const group of groups) {
        const hit = matchRowToGroup(row, group);
        if (hit && hit.reason === candidateReason) {
          matchedGroup = group;
          matchedInfo = hit;
          break;
        }
      }
      if (matchedGroup) break;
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
      );
      continue;
    }

    // Rule 6: unconfigured placeholders do not seed a new group when they
    // couldn't match any real checkout — unless there are no real checkouts
    // anywhere for this project (so the threads remain reachable).
    const group: WorkingGroup = {
      kind: row.kind,
      members: [],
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
    );
    groups.push(group);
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
      addCounts(counts, member.row.counts);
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
    for (const group of duplicates) {
      const ownerSeg = repositoryOwnerSegment(group.repositoryKey ?? group.repositoryKeys[0]);
      if (ownerSeg) {
        group.disambiguator = ownerSeg;
      }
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
