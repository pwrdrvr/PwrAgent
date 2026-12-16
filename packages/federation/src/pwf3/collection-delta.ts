import type { DeltaOp, Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { check, failure } from "./cbor";

export function collectionDelta<T>(prior: readonly T[], next: readonly T[], hash: (item: T) => string): DeltaOp<T>[] {
  check(prior.length <= 65536);
  const buckets = new Map<string, number[]>();
  for (let i = prior.length - 1; i >= 0; i--) {
    const key = hash(prior[i]);
    const bucket = buckets.get(key) ?? [];
    bucket.push(i);
    buckets.set(key, bucket);
  }
  return next.map((item) => {
    const index = buckets.get(hash(item))?.pop();
    return index === undefined ? { kind: "Insert", item } : { kind: "Keep", prior_idx: index };
  });
}

export function applyCollectionDelta<T>(prior: readonly T[], ops: readonly DeltaOp<T>[]): Pwf3IpcResult<T[]> {
  const used = new Set<number>();
  const value: T[] = [];
  if (!Array.isArray(prior) || !Array.isArray(ops)) return failure();
  for (const op of ops) {
    if (op?.kind === "Insert" && op.item !== undefined) {
      value.push(op.item);
    } else if (op?.kind === "Keep") {
      const i = op.prior_idx;
      if (!Number.isInteger(i) || i < 0 || i > 65535 || i >= prior.length || !Object.hasOwn(prior, i) || used.has(i)) return failure();
      used.add(i);
      value.push(prior[i]);
    } else {
      return failure();
    }
  }
  return { ok: true, value };
}
