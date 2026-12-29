import type { RegisterDirectoryFromDiskResponse } from "@pwragent/shared/contracts/agent";
import type { NavigationDirectoryGitStatus, NavigationDirectoryGitStatusUpdatedNotification } from "@pwragent/shared/contracts/navigation";

// Read starts, registration replies and live patches share the renderer's
// sequence. A page can outlive selection changes and arrive after either.
let nextOrder = 0;
export function directoryGitReadOrder(): number {
  return ++nextOrder;
}

type Status = NavigationDirectoryGitStatus | null;
type LiveUpdate = NavigationDirectoryGitStatusUpdatedNotification["params"];
type Observation = { order: number | symbol; fetchedAt?: number; read?: boolean };

/** Rows own the data. Only in-flight registrations need the actual events,
 * since the owner can normalize a picked path to a different directory key. */
export class DirectoryGitObservations {
  private readonly observations = new Map<string, Observation>();
  private readonly registering = new Set<Map<string, LiveUpdate>>();

  resetOwner(): void {
    this.observations.clear();
    this.registering.clear();
  }

  async register(read: () => Promise<RegisterDirectoryFromDiskResponse>): Promise<RegisterDirectoryFromDiskResponse> {
    const updates = new Map<string, LiveUpdate>();
    this.registering.add(updates);
    try {
      const result = await read();
      if (!result.ok) return result;
      const live = updates.get(result.directoryKey);
      if (live && (result.gitStatusFetchedAt === undefined || live.fetchedAt >= result.gitStatusFetchedAt)) {
        return { ...result, gitStatus: live.gitStatus, gitStatusFetchedAt: live.fetchedAt };
      }
      return result;
    } finally {
      this.registering.delete(updates);
    }
  }

  // The picker refresh can reuse pages and configuration from before the
  // folder was added. Live patches still apply. Once it settles, accept reads
  // started after that refresh, even if they report a real deletion.
  beginRegistrationRefresh(key: string, fetchedAt?: number): () => void {
    const token = Symbol();
    this.observations.set(key, { order: token, fetchedAt });
    return () => {
      const current = this.observations.get(key);
      if (current?.order === token) current.order = directoryGitReadOrder();
    };
  }

  live(update: LiveUpdate, loaded: boolean): boolean {
    const key = update.directoryKey;
    const previous = this.observations.get(key);
    if (previous?.fetchedAt !== undefined && update.fetchedAt < previous.fetchedAt) return false;
    for (const updates of this.registering) {
      if ((updates.get(key)?.fetchedAt ?? -Infinity) <= update.fetchedAt) updates.set(key, update);
    }
    if (loaded) this.patch(key, update.fetchedAt);
    return true;
  }

  patch(key: string, fetchedAt?: number): void {
    const previous = this.observations.get(key);
    const order = typeof previous?.order === "symbol" ? previous.order : directoryGitReadOrder();
    this.observations.set(key, { order, fetchedAt });
  }

  accept(key: string, order: number, fetchedAt?: number): boolean {
    const previous = this.observations.get(key);
    if (previous) {
      if (typeof previous.order === "symbol") return false;
      // A later index request can still serve a much older cached sample.
      // Compare times from the same owner, never the local wall clock.
      const delta = previous.fetchedAt !== undefined && fetchedAt !== undefined ? fetchedAt - previous.fetchedAt : 0;
      if (delta < 0 || (order <= previous.order && !(previous.read && delta > 0))) return false;
    }
    this.observations.set(key, { order, fetchedAt, read: true });
    return true;
  }

  retain(rows: ReadonlyMap<string, unknown>, selected?: string): void {
    for (const [key, observation] of this.observations) {
      if (typeof observation.order === "number" && key !== selected && !rows.has(key)) this.observations.delete(key);
    }
  }
}

/** Index rows omit the branch inventory. Retain it for the same checkout,
 * but never carry an old missing flag or error into a healthy observation. */
export function withDirectoryGitDetails(
  status: Status,
  previous: NavigationDirectoryGitStatus | undefined,
): NavigationDirectoryGitStatus | undefined {
  if (!status || status.directoryMissing || !previous || previous.directoryMissing
    || status.currentBranch !== previous.currentBranch || status.branches || !previous.branches) {
    return status ?? undefined;
  }
  const { branches, branchDetails, baseBranches, baseBranchDetails, recentCommits, handoffBranches,
    originRepository, remoteRepositories } = previous;
  const merged = { branches, branchDetails, baseBranches, baseBranchDetails, recentCommits, handoffBranches,
    originRepository, remoteRepositories, ...status };
  // Preserve identity when the compact fields agree. Reconciliation would
  // otherwise serialize the entire branch and commit inventory on every page.
  const fields = Object.keys(previous).concat(Object.keys(status)) as (keyof NavigationDirectoryGitStatus)[];
  return fields.every((key) => previous[key] === merged[key]) ? previous : merged;
}
