import { Pwf3CollectionId as Id, type CollectionRead, type CollectionResponse, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { check, decodeCbor } from "../pwf3/cbor";

type Value = DetCbor | undefined;

export function tuple(...values: Value[]) {
  const result = new Map<number, DetCbor>();
  values.forEach((value, index) => {
    if (value !== undefined) result.set(index + 1, value);
  });
  return result;
}

export function record(value: Value): ReadonlyMap<number, DetCbor> {
  check(value instanceof Map);
  return value;
}

export function body(payload: Uint8Array) {
  const decoded = decodeCbor(payload);
  check(decoded.ok);
  return record(decoded.value);
}

export function uint(value: Value, max = 0xffffffff) {
  check(typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max);
  return value;
}

export function seq(value: Value) {
  const n = typeof value === "bigint" ? value : BigInt(uint(value, Number.MAX_SAFE_INTEGER));
  check(n >= 0n && n <= 0xffffffffffffffffn);
  return n;
}

export function string(value: Value) {
  check(typeof value === "string");
  return value;
}

function bytes(value: Value, size?: number) {
  check(value instanceof Uint8Array && (size ? value.length === size : value.length <= 64));
  return value;
}

export function collection(value: Value) {
  const id = uint(value) as Id;
  check(Object.values(Id).includes(id));
  return id;
}

export function requestMap(r: CollectionRead) {
  const prior = r.known_baseline;
  return tuple(r.collection_id, r.scope_params, r.cursor, r.page_limit, r.anchor_id, r.known_rev,
    prior && tuple(prior.baseline_token, prior.range_rev), r.resume_seq);
}

export function readRequest(value: Value): CollectionRead {
  const m = record(value);
  check(m.has(2));
  const prior = m.has(7) ? record(m.get(7)) : undefined;
  return {
    collection_id: collection(m.get(1)), scope_params: m.get(2)!,
    cursor: m.has(3) ? bytes(m.get(3)) : undefined,
    page_limit: m.has(4) ? uint(m.get(4), 200) : undefined,
    anchor_id: m.has(5) ? string(m.get(5)) : undefined,
    known_rev: m.has(6) ? bytes(m.get(6), 32) : undefined,
    known_baseline: prior && { baseline_token: bytes(prior.get(1), 16), range_rev: bytes(prior.get(2), 32) },
    resume_seq: m.has(8) ? seq(m.get(8)) : undefined,
  };
}

export function responseMap(r: CollectionResponse) {
  const common = [r.collection_rev, r.resume_seq] as const;
  if (r.kind === "Unchanged") return tuple(1, ...common);
  if (r.kind === "RangeUnchanged") return tuple(2, ...common, r.range_rev, undefined, undefined, r.next_cursor);
  const rows = r.kind === "Page" ? r.items
    : r.ops.map(op => op.kind === "Keep" ? [1, op.prior_idx] : [2, op.item]);
  return tuple(r.kind === "Page" ? 3 : 4, ...common, r.range_rev, r.baseline_token, rows,
    r.next_cursor, "total_hint" in r ? r.total_hint : undefined, r.string_table);
}
