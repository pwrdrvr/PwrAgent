import type { DetCbor } from "@pwragent/shared/contracts/pwf3";
import type { Descriptor } from "@pwragent/shared/contracts/pwf3-schema";
import { sample } from "@pwragent/shared/contracts/__tests__/pwf3-minimal-request";

// Vary one path at a time. Include its optional ancestors, but leave siblings
// minimal. A list needs only one varied element. Never take a Cartesian product.
export function* choices(d: Descriptor): Generator<DetCbor> {
  const base = sample(d);
  yield base;
  switch (d.kind) {
    case "boolean": yield true; break;
    case "enum": yield* d.values.slice(1); break;
    case "refine": yield* choices(d.type); break;
    case "union":
      for (const branch of d.variants) yield* choices(branch);
      break;
    case "tagged":
      for (const [, branch] of d.cases) yield* choices(branch);
      break;
    case "record":
      if (!(base instanceof Map)) throw Error("record sample");
      for (const field of d.fields) {
        for (const value of choices(field.type)) yield new Map(base).set(field.key, value);
      }
      break;
    case "array":
      if (d.max > 0 && Array.isArray(base)) {
        for (const item of choices(d.item)) yield [item, ...base.slice(1)];
      }
      break;
    case "map":
      if (d.max > 0) for (const item of choices(d.item)) yield new Map([[1, item]]);
      break;
    case "pair":
      for (const first of choices(d.first)) yield [first, sample(d.second)];
      for (const second of choices(d.second)) yield [sample(d.first), second];
      break;
  }
}
