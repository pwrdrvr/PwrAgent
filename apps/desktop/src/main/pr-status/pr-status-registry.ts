import type { PrSummary } from "@pwragent/shared/contracts/navigation";

export type PrStatusRegistryEntry = {
  pr: PrSummary;
  fetchedAt: number;
  /**
   * In-memory timestamp (epoch ms) of the last successful live provider read
   * in this session. Never seeded from persisted cache or overlay rows, so
   * "Last checked …" reflects an actual check rather than the last status change.
   */
  checkedAt?: number;
  lastScheduledRefreshRequestedAt?: number;
  lastUserRefreshRequestedAt?: number;
};

function branchKey(pr: PrSummary, branch: string): string {
  return `${pr.provider}:${pr.org}/${pr.repo}`.toLowerCase() + ":" + branch;
}

/** Stack and CI gates look up candidates once per wait. Keep the two reverse
 * indexes in step with the same observations that own current PR status. */
export class PrStatusRegistry extends Map<string, PrStatusRegistryEntry> {
  private readonly heads = new Map<string, Set<PrSummary>>();
  private readonly branches = new Map<string, Set<PrSummary>>();

  // Map's iterable constructor would invoke set before the indexes exist.
  constructor() {
    super();
  }

  baseCandidates(pr: PrSummary): Iterable<PrSummary> {
    return pr.baseRefName === undefined ? [] : this.branches.get(branchKey(pr, pr.baseRefName)) ?? [];
  }

  atHead(sha: string): Iterable<PrSummary> {
    return this.heads.get(sha.trim().toLowerCase()) ?? [];
  }

  override set(key: string, entry: PrStatusRegistryEntry): this {
    const old = this.get(key);
    if (old) this.index(old.pr, false);
    this.index(entry.pr, true);
    return super.set(key, entry);
  }

  override delete(key: string): boolean {
    const old = this.get(key);
    if (old) this.index(old.pr, false);
    return super.delete(key);
  }

  override clear(): void {
    this.heads.clear();
    this.branches.clear();
    super.clear();
  }

  private index(pr: PrSummary, add: boolean): void {
    const update = (map: Map<string, Set<PrSummary>>, key: string) => {
      const rows = map.get(key);
      if (add) {
        if (rows) rows.add(pr);
        else map.set(key, new Set([pr]));
      } else {
        rows?.delete(pr);
        if (!rows?.size) map.delete(key);
      }
    };
    if (pr.headSha) update(this.heads, pr.headSha.trim().toLowerCase());
    if (pr.headRefName !== undefined) update(this.branches, branchKey(pr, pr.headRefName));
  }
}
