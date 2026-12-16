import { createHash } from "node:crypto";
import { projectBranches } from "@pwragent/owner-core/pwf3-domain-projections";
import type { WorkspaceGitSummary } from "@pwragent/shared/contracts/pwf3-domain";
import { encodeCollectionPage } from "@pwragent/federation/pwf3/budget-encoder";
import { CborSizeError, encodeCbor, revision } from "@pwragent/federation/pwf3/cbor";
import { NavigationBaselineLruCache, baselineByteLimit } from "@pwragent/owner-core/navigation-baseline-lru-cache";
import { Pwf3CollectionService, type CollectionSnapshot, type CollectionSources } from "@pwragent/owner-core/pwf3-collection-service";
import { Pwf3CollectionId as Id, type DetCbor } from "@pwragent/shared/contracts/pwf3";

// Page items start at depth 2. Delta inserts are nested one level deeper
// inside [2, item]. Check only the extra depth constraint without encoding twice.
function fitsInsert(item: DetCbor, depth = 3): boolean {
  if (depth > 64) return false;
  if (Array.isArray(item) || item instanceof Map) {
    for (const child of item.values()) {
      if (!fitsInsert(child, depth + 1)) return false;
    }
  }
  return true;
}

export function createCollectionService() {
  return new Pwf3CollectionService({ encode: encodeCbor, page: encodeCollectionPage, fitsInsert },
    new NavigationBaselineLruCache(baselineByteLimit, 2 * 1024 * 1024));
}

function projectRow(item: DetCbor) {
  try {
    return { item, revision: revision(encodeCbor(item)) };
  } catch (error) {
    if (!(error instanceof CborSizeError)) throw error;
    // Retain only the unservable slot. The CBOR break byte cannot be a
    // standalone row, so this marker never aliases a servable revision.
    return { oversized: true as const, revision: revision(Uint8Array.of(0xff)) };
  }
}

// Build once per owner projection change. Read requests only visit the admitted window.
export function projectCollection(items: readonly DetCbor[], seq: bigint, anchors?: ReadonlyMap<string, number>): CollectionSnapshot {
  const rows = items.map(projectRow);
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

// Bind owner-authorized snapshot providers once. The selected provider alone
// receives scope_params. Peer identity comes separately from the caller.
export type OwnerCollections = Record<keyof typeof Id, (scope: DetCbor) => CollectionSnapshot>;

export function bindOwnerCollections(owner: OwnerCollections): CollectionSources {
  const sources = {} as CollectionSources;
  for (const name of Object.keys(Id) as (keyof typeof Id)[]) {
    sources[Id[name]] = (scope) => owner[name](scope);
  }
  return sources;
}
