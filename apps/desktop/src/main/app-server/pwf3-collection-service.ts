import { createHash } from "node:crypto";
import { projectBranches } from "@pwragent/owner-core/pwf3-domain-projections";
import type { WorkspaceGitSummary } from "@pwragent/shared/contracts/pwf3-domain";
import { encodeCollectionPage } from "@pwragent/federation/pwf3/budget-encoder";
import { CborSizeError, encodeCbor, encodePageRow, revision } from "@pwragent/federation/pwf3/cbor";
import { NavigationBaselineLruCache, baselineByteLimit } from "@pwragent/owner-core/navigation-baseline-lru-cache";
import { Pwf3CollectionService, type CollectionSnapshot, type CollectionSources } from "@pwragent/owner-core/pwf3-collection-service";
import { Pwf3CollectionId as Id, WireErrorCode, type DetCbor } from "@pwragent/shared/contracts/pwf3";

export const MAX_PWF3_PROJECTION_BYTES = 8 * 1024 * 1024;
export const MAX_RETAINED_PWF3_PROJECTION_BYTES = 16 * 1024 * 1024;
const MAX_RETAINED_PWF3_PROJECTIONS = 256;

export type Pwf3CollectionProjection = CollectionSnapshot & { backingBytes: number };
type RankBacking = { ranks: Float64Array; seq: bigint; backingBytes: number };

// A single byte budget across every authorized viewer and owner observation.
// The per-viewer keys carry no backing and never share a peer's snapshot.
const retainedProjections = new Map<symbol, Pwf3CollectionProjection | RankBacking>();
let retainedBytes = 0;

export function retainedPwf3ProjectionBytes() { return retainedBytes; }

function readBacking(key: symbol) {
  const projection = retainedProjections.get(key);
  if (projection) {
    retainedProjections.delete(key);
    retainedProjections.set(key, projection);
  }
  return projection;
}

export function readRetainedProjection(key: symbol) {
  const entry = readBacking(key);
  return entry && !("ranks" in entry) ? entry : undefined;
}

export function readRetainedRanks(key: symbol) {
  const entry = readBacking(key);
  return entry && "ranks" in entry ? entry.ranks : undefined;
}

export function retainRanks(key: symbol, ranks: Float64Array) {
  const backingBytes = 64 + ranks.byteLength;
  if (backingBytes <= MAX_PWF3_PROJECTION_BYTES) retainProjection(key, { ranks, backingBytes, seq: 0n });
}

export function retainProjection(key: symbol, projection: Pwf3CollectionProjection | RankBacking): boolean {
  if (projection.backingBytes > MAX_PWF3_PROJECTION_BYTES) throw new RangeError("Invalid collection backing size");
  const previous = retainedProjections.get(key);
  if (previous && previous.seq > projection.seq) return false;
  if (previous) {
    retainedProjections.delete(key);
    retainedBytes -= previous.backingBytes;
  }
  while (retainedProjections.size >= MAX_RETAINED_PWF3_PROJECTIONS
    || retainedBytes + projection.backingBytes > MAX_RETAINED_PWF3_PROJECTION_BYTES) {
    const [oldest, snapshot] = retainedProjections.entries().next().value!;
    retainedProjections.delete(oldest);
    retainedBytes -= snapshot.backingBytes;
  }
  retainedProjections.set(key, projection);
  retainedBytes += projection.backingBytes;
  return true;
}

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

function projectRow(item: DetCbor, cache: boolean) {
  try {
    const bytes = cache ? encodePageRow(item) : encodeCbor(item);
    // Charge both the projected value and any retained wire copy.
    return { item, revision: revision(bytes), encoded: cache ? bytes : undefined,
      backingBytes: bytes.length * (cache ? 2 : 1) + 32 };
  } catch (error) {
    if (!(error instanceof CborSizeError)) throw error;
    // Retain only the unservable slot. The CBOR break byte cannot be a
    // standalone row, so this marker never aliases a servable revision.
    return { oversized: true as const, revision: revision(Uint8Array.of(0xff)), backingBytes: 32 };
  }
}

// Build once per owner projection change. Read requests only visit the admitted window.
export function projectCollection(items: Iterable<DetCbor>, seq: bigint, anchors?: ReadonlyMap<string, number>,
  projection?: { scope: DetCbor; metadata: DetCbor }, cacheRows: boolean | "queue" = false): Pwf3CollectionProjection {
  const rows: ReturnType<typeof projectRow>[] = [];
  const digest = createHash("sha256");
  let backingBytes = 64;
  if (projection) {
    // Identical bytes in distinct scopes cannot confirm the viewer's baseline.
    const encoded = encodeCbor(projection.metadata);
    digest.update(revision(encodeCbor(projection.scope)));
    digest.update(revision(encoded));
    backingBytes += encoded.length;
  }
  // Stream queue projection into the same encoder that produces page rows.
  // Drop the optional wire cache before refusing a large, otherwise valid FIFO.
  let keepBytes = !!cacheRows;
  function checkBudget() {
    if (cacheRows !== "queue" || backingBytes <= MAX_PWF3_PROJECTION_BYTES) return;
    if (keepBytes) {
      keepBytes = false;
      for (const row of rows) {
        if (!row.encoded) continue;
        backingBytes -= row.encoded.length;
        row.encoded = undefined;
      }
    }
    if (backingBytes > MAX_PWF3_PROJECTION_BYTES) {
      throw Object.assign(new Error("Queue exceeds projection budget"), { code: WireErrorCode.ERR_OVERLOADED_BUSY });
    }
  }
  for (const item of items) {
    const row = projectRow(item, keepBytes);
    rows.push(row);
    digest.update(row.revision);
    backingBytes += row.backingBytes;
    checkBudget();
  }
  if (cacheRows && anchors) {
    for (const id of anchors.keys()) backingBytes += Buffer.byteLength(id) + 4;
    checkBudget();
  }
  return {
    revision: digest.digest(), metadata: projection?.metadata,
    seq, backingBytes, length: rows.length, row: (index) => rows[index], anchor: (id) => anchors?.get(id),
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
