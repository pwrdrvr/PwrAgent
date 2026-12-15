import { createHash } from "node:crypto";
import { projectBranches } from "@pwragent/owner-core/pwf3-domain-projections";
import type { WorkspaceGitSummary } from "@pwragent/shared/contracts/pwf3-domain";
import { encodeCollectionPage } from "@pwragent/federation/pwf3/budget-encoder";
import { encodeCbor, revision } from "@pwragent/federation/pwf3/cbor";
import { NavigationBaselineLruCache, baselineByteLimit } from "@pwragent/owner-core/navigation-baseline-lru-cache";
import { Pwf3CollectionService, type CollectionSnapshot } from "@pwragent/owner-core/pwf3-collection-service";
import type { DetCbor } from "@pwragent/shared/contracts/pwf3";

export function createCollectionService() {
  return new Pwf3CollectionService({ encode: encodeCbor, page: encodeCollectionPage },
    new NavigationBaselineLruCache(baselineByteLimit, 2 * 1024 * 1024));
}

// Build once per owner projection change. Read requests only visit the admitted window.
export function projectCollection(items: readonly DetCbor[], seq: bigint, anchors?: ReadonlyMap<string, number>): CollectionSnapshot {
  const rows = items.map((item) => ({ item, revision: revision(encodeCbor(item)) }));
  const digest = createHash("sha256");
  for (const row of rows) digest.update(row.revision);
  return {
    revision: digest.digest(),
    seq, length: rows.length, row: (index) => rows[index], anchor: (id) => anchors?.get(id),
  };
}

export function projectWorkspaceDirs(summaries: readonly WorkspaceGitSummary[], seq: bigint) {
  return projectCollection(summaries.map((summary) => {
    const fields = new Map<number, DetCbor>([
      [1, summary.dirId], [2, summary.path], [6, summary.gitFlags], [7, summary.ahead],
      [8, summary.behind], [9, summary.branchCount], [10, summary.commitCount], [11, summary.gitRev],
    ]);
    if (summary.repoKey !== undefined) fields.set(3, summary.repoKey);
    if (summary.headBranch !== undefined) fields.set(4, summary.headBranch);
    if (summary.headShaShort !== undefined) fields.set(5, summary.headShaShort);
    return fields;
  }), seq, new Map(summaries.map((summary, i) => [summary.dirId, i])));
}

export function projectWorkspaceBranches(input: Parameters<typeof projectBranches>[0], seq: bigint) {
  const { entries } = projectBranches(input);
  return projectCollection(entries.map(({ name, flags, lastCommitAtMs }) => {
    const fields = new Map<number, DetCbor>([[1, name], [2, flags]]);
    if (lastCommitAtMs !== undefined) fields.set(3, lastCommitAtMs);
    return fields;
  }), seq, new Map(entries.map((entry, i) => [entry.name, i])));
}
