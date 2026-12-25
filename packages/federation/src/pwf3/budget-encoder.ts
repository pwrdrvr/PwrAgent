import { NAVIGATION_RANGE_REVALIDATION_MAX_PAGES } from "@pwragent/shared/contracts/navigation";
import {
  PWF3_HEADER_BYTES, WireErrorCode,
  type CollectionResponse, type DetCbor, type Pwf3IpcResult,
} from "@pwragent/shared/contracts/pwf3";
import { CborSizeError, check, decodeCbor, encodeCbor, encodePageRow, encodeStringTable, failure } from "./cbor";

const headerBudget = 4096;
type Page = Extract<CollectionResponse, { kind: "Page" }>;
type Metadata = Omit<Page, "items" | "kind">;

export const responseTags = {
  Unchanged: 1, RangeUnchanged: 2, Page: 3, Delta: 4,
} as const satisfies Record<CollectionResponse["kind"], number>;

export function validTotalHint(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

// Keys 1..10: tag, revision, sequence, range, token, rows, cursor, total, IDs, projection metadata.
// Metadata is finalized after admission so the cursor covers only emitted rows.
export function encodeCollectionPage(
  items: Iterable<DetCbor>,
  finalize: (count: number) => Metadata,
  limit = 50,
  // Only immutable owner projections supply depth-checked page rows.
  encoded?: readonly (Uint8Array | undefined)[],
  fixedMetadata?: DetCbor,
): Pwf3IpcResult<{ bytes: Buffer; count: number }> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) return failure(WireErrorCode.ERR_INVALID_REQUEST);
  // A dashboard can have more than 4 KiB of coverage alone. Encode its
  // fixed projection metadata once, before consuming any rows.
  let reserved: Buffer | undefined;
  try {
    if (fixedMetadata !== undefined) reserved = encodeCbor(fixedMetadata);
  } catch (error) {
    return failure(error instanceof CborSizeError ? WireErrorCode.ERR_FRAME_TOO_LARGE : WireErrorCode.ERR_INVALID_REQUEST);
  }
  const headroom = headerBudget + (reserved?.length ?? 0);
  const available = 256 * 1024 - headroom;
  if (available < 0) return failure(WireErrorCode.ERR_FRAME_TOO_LARGE);
  const rows: Uint8Array[] = [];
  let running = 0;
  for (const item of items) {
    let bytes: Uint8Array | undefined;
    try {
      bytes = encoded?.[rows.length] ?? encodePageRow(item);
    } catch (error) {
      if (!(error instanceof CborSizeError)) return failure(WireErrorCode.ERR_INVALID_REQUEST);
    }
    if (!bytes || running + bytes.length > available) {
      if (!rows.length) return failure(WireErrorCode.ERR_ITEM_TOO_LARGE);
      break;
    }
    rows.push(bytes);
    running += bytes.length;
    if (rows.length === limit) break;
  }
  const count = rows.length;
  const meta = finalize(count);
  try {
    check(meta.collection_rev.length === 32 && meta.range_rev.length === 32
      && meta.baseline_token.length === 16 && meta.resume_seq >= 0n);
    const prefix = [
      encodeCbor(1), encodeCbor(responseTags.Page),
      encodeCbor(2), encodeCbor(meta.collection_rev),
      encodeCbor(3), encodeCbor(meta.resume_epoch === undefined ? meta.resume_seq
        : new Map([[1, meta.resume_epoch], [2, meta.resume_seq]])),
      encodeCbor(4), encodeCbor(meta.range_rev),
      encodeCbor(5), encodeCbor(meta.baseline_token),
      encodeCbor(6), Buffer.from(count < 24 ? [128 + count] : [152, count]),
    ];
    const suffix: Buffer[] = [];
    if (meta.next_cursor) {
      check(meta.next_cursor.length <= 64);
      suffix.push(encodeCbor(7), encodeCbor(meta.next_cursor));
    }
    if (meta.total_hint !== undefined) {
      check(validTotalHint(meta.total_hint));
      suffix.push(encodeCbor(8), encodeCbor(meta.total_hint));
    }
    if (reserved) check(meta.metadata === fixedMetadata);
    const metadata = meta.metadata === undefined ? [] : [encodeCbor(10), reserved ?? encodeCbor(meta.metadata)];
    // The map header and the string-table key each take one byte.
    const overhead = [...prefix, ...suffix, ...metadata].reduce((sum, part) => sum + part.length, PWF3_HEADER_BYTES + 1);
    if (overhead > headroom) return failure(WireErrorCode.ERR_FRAME_TOO_LARGE);
    if (meta.string_table) {
      suffix.push(encodeCbor(9), encodeStringTable(meta.string_table, headroom - overhead - 1));
    }
    suffix.push(...metadata);
    const map = Buffer.from([160 + 6 + suffix.length / 2]);
    return { ok: true, value: { bytes: Buffer.concat([map, ...prefix, ...rows, ...suffix]), count } };
  } catch (error) {
    if (error instanceof CborSizeError) return failure(WireErrorCode.ERR_FRAME_TOO_LARGE);
    return failure(WireErrorCode.ERR_INVALID_REQUEST);
  }
}

export function decodeCollectionResponse(bytes: Uint8Array): Pwf3IpcResult<CollectionResponse> {
  const decoded = decodeCbor(bytes);
  if (!decoded.ok) return decoded;
  try {
    const fields = decoded.value;
    const head = decodePage(fields);
    if (!(fields instanceof Map) || !fields.has(11)) return { ok: true, value: head };
    const range = fields.get(11);
    check(Array.isArray(range) && range.length > 0 && range.length <= NAVIGATION_RANGE_REVALIDATION_MAX_PAGES);
    const range_pages = range.map(page => {
      check(page instanceof Map && !page.has(11) && !page.has(10));
      const result = decodePage(page);
      check(result.kind !== "Unchanged" && result.resume_epoch === head.resume_epoch && result.resume_seq === head.resume_seq
        && Buffer.from(head.collection_rev).equals(result.collection_rev));
      return result;
    });
    return { ok: true, value: { ...head, range_pages } };
  } catch {
    return failure();
  }

  function decodePage(fields: DetCbor): CollectionResponse {
    check(fields instanceof Map);
    function binary(data: unknown, size: number) {
      check(data instanceof Uint8Array && data.length === size);
      return data;
    }
    const tag = fields.get(1);
    const cursorState = fields.get(3);
    const seq = cursorState instanceof Map ? cursorState.get(2) : cursorState;
    const epoch = cursorState instanceof Map ? cursorState.get(1) : undefined;
    if (cursorState instanceof Map) check(cursorState.size === 2
      && (typeof epoch === "bigint" || typeof epoch === "number") && epoch >= 0);
    check((typeof seq === "bigint" || typeof seq === "number") && seq >= 0);
    const base = { collection_rev: binary(fields.get(2), 32), resume_seq: BigInt(seq),
      ...(epoch !== undefined && { resume_epoch: BigInt(epoch) }),
      ...(fields.has(10) && { metadata: fields.get(10) }) };
    if (tag === responseTags.Unchanged) return { ...base, kind: "Unchanged" };
    const cursor = fields.get(7);
    check(cursor === undefined || (cursor instanceof Uint8Array && cursor.length <= 64));
    const range = { ...base, range_rev: binary(fields.get(4), 32), next_cursor: cursor };
    if (tag === responseTags.RangeUnchanged) return { ...range, kind: "RangeUnchanged" };
    const table = fields.get(9);
    check(table === undefined || (Array.isArray(table) && table.every((id) => typeof id === "string")
      && new Set(table).size === table.length));
    const total = fields.get(8);
    check(total === undefined || validTotalHint(total));
    const page = { ...range, ...(total === undefined ? {} : { total_hint: total }), baseline_token: binary(fields.get(5), 16), string_table: table };
    const rows = fields.get(6);
    check(Array.isArray(rows) && rows.length <= 200);
    if (tag === responseTags.Page) {
      return { ...page, kind: "Page", items: rows };
    }
    check(tag === responseTags.Delta);
    const ops = rows.map((row) => {
      check(Array.isArray(row) && row.length === 2);
      if (row[0] === 1) {
        check(Number.isInteger(row[1]) && row[1] >= 0 && row[1] <= 65535);
        return { kind: "Keep" as const, prior_idx: row[1] };
      }
      check(row[0] === 2);
      return { kind: "Insert" as const, item: row[1] };
    });
    return { ...page, kind: "Delta", ops };
  }
}
