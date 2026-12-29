import type { NavigationDirectoryGitStatus } from "@pwragent/shared/contracts/navigation";

// Read starts, registration replies and live patches share the renderer's
// sequence. A page can outlive selection changes and arrive after either.
let nextOrder = 0;
export function directoryGitReadOrder(): number {
  return ++nextOrder;
}

type Status = NavigationDirectoryGitStatus | null;

/** Keep only the order of the last accepted observation. The row owns the data. */
export class DirectoryGitObservations {
  private readonly orders = new Map<string, number | symbol>();

  // The picker refresh can reuse pages and configuration from before the
  // folder was added. Live patches still apply. Once it settles, accept reads
  // started after that refresh, even if they report a real deletion.
  beginRegistrationRefresh(key: string): () => void {
    const token = Symbol();
    this.orders.set(key, token);
    return () => {
      if (this.orders.get(key) === token) this.orders.set(key, directoryGitReadOrder());
    };
  }

  patch(key: string): void {
    if (typeof this.orders.get(key) !== "symbol") this.orders.set(key, directoryGitReadOrder());
  }

  accept(key: string, order: number): boolean {
    const previous = this.orders.get(key);
    if (typeof previous === "symbol" || order <= (previous ?? 0)) return false;
    this.orders.set(key, order);
    return true;
  }

  retain(rows: ReadonlyMap<string, unknown>, selected?: string): void {
    for (const [key, order] of this.orders) {
      if (typeof order === "number" && key !== selected && !rows.has(key)) this.orders.delete(key);
    }
  }
}

/** Index rows omit the branch inventory. Retain it for the same checkout,
 * but never carry an old missing flag or error into a healthy observation. */
export function withDirectoryGitDetails(
  status: Status,
  previous: NavigationDirectoryGitStatus | undefined,
): NavigationDirectoryGitStatus | undefined {
  if (!status || status.directoryMissing || status.syncState === "status-unavailable" || !previous || previous.directoryMissing
    || status.currentBranch !== previous.currentBranch || status.branches || !previous.branches) {
    return status ?? undefined;
  }
  const { branches, branchDetails, baseBranches, baseBranchDetails, recentCommits, handoffBranches,
    originRepository, remoteRepositories } = previous;
  return { branches, branchDetails, baseBranches, baseBranchDetails, recentCommits, handoffBranches,
    originRepository, remoteRepositories, ...status };
}
