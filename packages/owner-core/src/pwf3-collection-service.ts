import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  Pwf3CollectionId, WireErrorCode, wireRetryable,
  type CollectionRead, type CollectionResponse, type DetCbor, type Pwf3IpcResult,
} from "@pwragent/shared/contracts/pwf3";
import type { NavigationBaselineLruCache } from "./navigation-baseline-lru-cache";

type Metadata = Omit<Extract<CollectionResponse, { kind: "Page" }>, "items" | "kind">;

export interface CollectionCodec {
  encode(value: DetCbor): Uint8Array;
  fitsInsert(item: DetCbor, depth?: number): boolean;
  page(items: Iterable<DetCbor>, finalize: (count: number) => Metadata, limit: number, encoded?: readonly (Uint8Array | undefined)[],
    fixedMetadata?: DetCbor):
    Pwf3IpcResult<{ bytes: Uint8Array; count: number }>;
}

// Immutable, already authorized owner projection. Compute revisions on update,
// never by walking the entire projection at read time.
export interface CollectionSnapshot {
  metadata?: DetCbor;
  epoch?: bigint;
  revision: Uint8Array;
  seq: bigint;
  length: number;
  anchor?(id: string): number | undefined;
  row(index: number): { revision: Uint8Array } & (
    | { item: DetCbor; oversized?: false; encoded?: Uint8Array }
    | { oversized: true; item?: never }
  );
}

export type CollectionSources = Record<Pwf3CollectionId, (scope: DetCbor) => CollectionSnapshot>;

function failure(code: WireErrorCode) {
  return { ok: false, error: { code, retryable: wireRetryable[code] } } as const;
}

export class Pwf3CollectionService {
  private readonly secret = randomBytes(32);

  constructor(private readonly codec: CollectionCodec, private readonly cache: NavigationBaselineLruCache) {}

  read(peer: string, request: CollectionRead, sources: CollectionSources, encodedPage?: (bytes: Uint8Array) => void,
    rpcEnvelope = false, projection?: number): Pwf3IpcResult<CollectionResponse> {
    const { collection_id, scope_params, cursor, anchor_id, known_rev, known_baseline, page_limit = 50 } = request;
    if (!Object.values(Pwf3CollectionId).includes(collection_id)
      || !Number.isInteger(page_limit) || page_limit < 1 || page_limit > 200
      || (cursor && anchor_id !== undefined) || (known_rev && known_rev.length !== 32)
      || (known_baseline && (known_baseline.range_rev.length !== 32 || known_baseline.baseline_token.length !== 16))) {
      return failure(WireErrorCode.ERR_INVALID_REQUEST);
    }
    let scope: Uint8Array;
    try {
      // A replacement session may have the same principal and content.
      // Bind its continuation to the authenticated projection as well.
      scope = this.codec.encode(projection === undefined ? [peer, collection_id, scope_params]
        : [peer, collection_id, scope_params, projection]);
    } catch {
      return failure(WireErrorCode.ERR_INVALID_REQUEST);
    }
    const snapshot = sources[collection_id](scope_params);
    if (snapshot.revision.length !== 32 || snapshot.seq < 0n || snapshot.seq > 0xffffffffffffffffn
      || !Number.isSafeInteger(snapshot.length) || snapshot.length < 0 || snapshot.length > 0xffffffff) {
      return failure(WireErrorCode.ERR_INTERNAL);
    }
    if ((request.resume_epoch !== undefined && request.resume_epoch !== snapshot.epoch)
      || (request.resume_seq !== undefined && (request.resume_seq < 0n || request.resume_seq > snapshot.seq))) {
      return failure(WireErrorCode.ERR_CURSOR_EXPIRED);
    }
    const common = { collection_rev: snapshot.revision, resume_seq: snapshot.seq,
      ...(snapshot.epoch !== undefined && { resume_epoch: snapshot.epoch }),
      ...(snapshot.metadata !== undefined && { metadata: snapshot.metadata }) };
    // Thread-list revisions cover ordered rows including backend (17) and id (1).
    // Bind the binary offset to that revision, never to a bare thread ID.
    const mintCursor = (offset: number) => {
      const position = Buffer.alloc(4);
      position.writeUInt32BE(offset);
      const mac = createHmac("sha256", this.secret).update(scope).update(snapshot.revision).update(position).digest();
      return Buffer.concat([position, mac.subarray(0, 28)]);
    };
    let start = 0;
    if (cursor) {
      if (cursor.length !== 32) return failure(WireErrorCode.ERR_CURSOR_EXPIRED);
      start = Buffer.from(cursor).readUInt32BE();
      if (start >= snapshot.length || !mintCursor(start).equals(cursor)) return failure(WireErrorCode.ERR_CURSOR_EXPIRED);
    } else if (anchor_id !== undefined) {
      const index = snapshot.anchor?.(anchor_id);
      if (index === undefined || index < 0 || index >= snapshot.length) return failure(WireErrorCode.ERR_ANCHOR_NOT_FOUND);
      start = index;
    }
    if (known_rev && Buffer.from(snapshot.revision).equals(known_rev)) {
      return { ok: true, value: { kind: "Unchanged", ...common } };
    }

    const window = this.codec.encode([start, page_limit, anchor_id ?? null]);
    const token = (range: Uint8Array) => createHmac("sha256", this.secret)
      .update(scope).update(window).update(range).digest().subarray(0, 16);
    const prior = known_baseline && token(known_baseline.range_rev).equals(known_baseline.baseline_token)
      ? known_baseline : undefined;
    // Cache layout: collection SHA-256, admitted count (0..200), then row
    // hashes. Read only the header when refreshing an unchanged snapshot.
    const key = prior && Buffer.from(prior.baseline_token).toString("hex");
    const headerSize = 33;
    const header = key && this.cache.get(peer, key, headerSize);
    const continuation = (count: number) => start + count < snapshot.length
      ? { next_cursor: mintCursor(start + count) } : {};
    if (prior && header && Buffer.from(snapshot.revision).equals(header.subarray(0, 32))) {
      return { ok: true, value: {
        kind: "RangeUnchanged", ...common, range_rev: prior.range_rev, ...continuation(header[32]),
      } };
    }

    const items: DetCbor[] = [];
    const hashes: Uint8Array[] = [];
    const encodedRows: (Uint8Array | undefined)[] = [];
    // RPC_OK nests CollectionResponse one level deeper than IPC. A wrapped
    // Page row starts at the same depth as an unwrapped Delta insertion.
    const fitsPage = (item: DetCbor) => !rpcEnvelope || this.codec.fitsInsert(item, 3);
    function* rows() {
      for (let i = start; i < snapshot.length; i++) {
        const row = snapshot.row(i);
        if (row.oversized || !fitsPage(row.item)) return;
        const { item, revision } = row;
        if (revision.length !== 32) throw new RangeError("Expected SHA-256 row revision");
        hashes.push(revision);
        encodedRows.push(row.encoded);
        items.push(item);
        yield item;
      }
    }
    let meta!: Metadata;
    const encoded = this.codec.page(rows(), (count) => {
      items.length = hashes.length = count;
      const range_rev = createHash("sha256").update(this.codec.encode(hashes)).digest();
      meta = {
        ...common, range_rev, baseline_token: token(range_rev), total_hint: snapshot.length,
        ...continuation(count),
      };
      return meta;
      // Metadata can be far larger than a page header. Set its bytes aside first.
    }, page_limit, encodedRows, snapshot.metadata);
    if (!encoded.ok) return encoded;
    if (start < snapshot.length && items.length === 0) return failure(WireErrorCode.ERR_ITEM_TOO_LARGE);
    const old = key && header && this.cache.get(peer, key)?.subarray(headerSize);
    this.cache.set(peer, Buffer.from(meta.baseline_token).toString("hex"),
      Buffer.concat([snapshot.revision, Uint8Array.of(items.length), ...hashes]));
    if (prior && Buffer.from(meta.range_rev).equals(prior.range_rev)) {
      return { ok: true, value: {
        kind: "RangeUnchanged", ...common, range_rev: meta.range_rev, next_cursor: meta.next_cursor,
      } };
    }
    // Even the worst-case operation wrappers fit when reserving 8 bytes per row.
    if (old && encoded.value.bytes.length + items.length * 8 <= 256 * 1024) {
      const slots = new Map<string, number[]>();
      for (let i = old.length - 32; i >= 0; i -= 32) {
        const key = Buffer.from(old.subarray(i, i + 32)).toString("hex");
        const indices = slots.get(key) ?? [];
        indices.push(i / 32);
        slots.set(key, indices);
      }
      const ops = items.map((item, i) => {
        const prior_idx = slots.get(Buffer.from(hashes[i]).toString("hex"))?.pop();
        return prior_idx === undefined ? { kind: "Insert", item } as const : { kind: "Keep", prior_idx } as const;
      });
      if (ops.some((op) => op.kind === "Keep")
        && ops.every((op) => op.kind === "Keep" || this.codec.fitsInsert(op.item, rpcEnvelope ? 4 : 3))) {
        return { ok: true, value: { kind: "Delta", ...meta, ops } };
      }
    }
    encodedPage?.(encoded.value.bytes);
    return { ok: true, value: { kind: "Page", ...meta, items } };
  }
}
