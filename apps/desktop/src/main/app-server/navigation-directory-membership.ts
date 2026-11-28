import { buildThreadIdentityKey, type NavigationDirectorySummary, type NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import { canonicalizeNavigationPath, classifyDirectoryInProfile, type DirectoryDescriptor } from "@pwragent/shared/directory-navigation";
import { compareThreadsByCreatedAtDesc } from "@pwragent/shared/thread-pins";
import { isToolManagedWorktreePath } from "@pwragent/shared/worktree-paths";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";

export type DirectoryLifecycleEdit = {
  added: boolean;
  row: NavigationThreadSummary;
  directory?: NavigationDirectorySummary;
  rows: ReadonlyMap<string, NavigationThreadSummary>;
};

function needsResolution(descriptor: DirectoryDescriptor): boolean {
  return descriptor.kind !== "directory" || !descriptor.path || isToolManagedWorktreePath(descriptor.path);
}

const UNLINKED: DirectoryDescriptor = { key: "unlinked", kind: "unlinked", label: "No linked directory" };
type DirectoryPatch = { position: number; directory: NavigationDirectorySummary } | { position?: undefined; directory?: undefined };

/** The fast path keeps directory geometry fixed. Everything that can change
 * a different row's home or the display identity goes through discovery. */
export class NavigationDirectoryMembership {
  private readonly positions = new Map<string, number>();
  private readonly uncertainKeys = new Set<string>();
  private readonly dependentLabels = new Set<string>();
  private readonly tiedDirectoryKeys = new Set<string>();

  constructor(index: NavigationQueryIndex, private readonly workspaceRoots?: string[]) {
    const membership = new Map<string, NavigationDirectorySummary>();
    const ordered = index.directories.toSorted((left, right) => left.label.localeCompare(right.label));
    for (let i = 1; i < ordered.length; i++) {
      const left = ordered[i - 1]!;
      const right = ordered[i]!;
      if (left.label.localeCompare(right.label) === 0) {
        this.tiedDirectoryKeys.add(left.key);
        this.tiedDirectoryKeys.add(right.key);
      }
    }
    for (const [position, directory] of index.directories.entries()) {
      this.positions.set(directory.key, position);
      const aliases = [...(index.directoryCaseAliases?.[directory.key] ?? []),
        ...(index.worktreeProjectAliases?.[directory.key] ?? []),
        ...(directory.checkoutPaths ?? []).map((path) => `directory:${path}`)];
      if (aliases.length || directory.kind === "workspace" || directory.localAvailability || directory.peerProject) this.uncertainKeys.add(directory.key);
      for (const alias of aliases) this.uncertainKeys.add(alias);
      for (const key of directory.threadKeys) membership.set(key, directory);
    }
    for (const row of index.threads) {
      const descriptors = this.descriptors(row);
      for (const descriptor of descriptors) if (needsResolution(descriptor)) this.dependentLabels.add(descriptor.label);
      const directory = membership.get(buildThreadIdentityKey(row.source, row.id));
      if (directory && (descriptors.some(needsResolution)
        || (descriptors[0] ?? UNLINKED).key !== directory.key
        || (descriptors[0] ?? UNLINKED).label !== directory.label)) this.uncertainKeys.add(directory.key);
    }
  }

  private descriptors(row: NavigationThreadSummary): DirectoryDescriptor[] {
    return row.linkedDirectories.map((directory) => classifyDirectoryInProfile(directory, this.workspaceRoots));
  }

  canRecount(directory: NavigationDirectorySummary): boolean {
    return !this.uncertainKeys.has(directory.key);
  }

  /** undefined means the current membership cannot certify the new geometry.
   * An empty result represents a row with no visible directory. */
  patch(index: NavigationQueryIndex, member: NavigationThreadSummary, added: boolean,
    previousPositions: ReadonlyMap<string, number>, row: (id: string) => NavigationThreadSummary | undefined): DirectoryPatch | undefined {
    const id = buildThreadIdentityKey(member.source, member.id);
    const descriptors = this.descriptors(member);
    if (descriptors.some((descriptor) => needsResolution(descriptor)
      || this.uncertainKeys.has(descriptor.key) || this.dependentLabels.has(descriptor.label))
      || member.linkedDirectories.some((link) => this.uncertainKeys.has(`directory:${canonicalizeNavigationPath(link.path)}`))) return undefined;
    const home = descriptors[0] ?? (member.projectKey?.trim() ? undefined : UNLINKED);
    if (!home) return {};
    const position = this.positions.get(home.key);
    if (position === undefined || this.uncertainKeys.has(home.key)) return undefined;
    const directory = index.directories[position]!;
    const keys = directory.threadKeys;
    const tiedLabel = this.tiedDirectoryKeys.has(directory.key);
    // Across a zero-member boundary the saved launchpad must keep the row's
    // label and place. A disappearing project could be another checkout's donor.
    if (directory.label !== home.label || directory.path !== home.path || directory.kind !== home.kind) return undefined;
    if (keys.length <= Number(!added)) {
      const launchpad = directory.launchpad;
      if (!launchpad || tiedLabel || launchpad.directoryLabel !== directory.label
        || launchpad.directoryPath !== directory.path || launchpad.directoryKind !== directory.kind) return undefined;
    }
    const oldSlot = added ? -1 : keys.indexOf(id);
    if (!added && oldSlot === -1) return undefined;
    if (!added && tiedLabel
      && !keys.some((key) => previousPositions.get(key)! < previousPositions.get(id)!)) return undefined;
    const slot = added ? insertionPosition(keys, member, row) : oldSlot;
    const threadKeys = keys.slice();
    threadKeys.splice(slot, Number(!added), ...(added ? [id] : []));
    let latestUpdatedAt = Math.max(directory.latestUpdatedAt ?? 0, member.updatedAt ?? 0);
    if (!added && latestUpdatedAt === (member.updatedAt ?? 0)) {
      latestUpdatedAt = directory.launchpad?.updatedAt ?? 0;
      for (const key of threadKeys) latestUpdatedAt = Math.max(latestUpdatedAt, row(key)?.updatedAt ?? 0);
    }
    return { position, directory: { ...directory, threadKeys, latestUpdatedAt,
      needsAttentionCount: directory.needsAttentionCount + (added ? 1 : -1) * Number(member.inbox.inInbox) } };
  }
}

function insertionPosition(keys: readonly string[], member: NavigationThreadSummary,
  row: (id: string) => NavigationThreadSummary | undefined): number {
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    // The new member follows existing members on a creation-order tie.
    if (compareThreadsByCreatedAtDesc(member, row(keys[middle]!)!) < 0) high = middle;
    else low = middle + 1;
  }
  return low;
}
