import type { DetCbor } from "@pwragent/shared/contracts/pwf3";
import type { Descriptor } from "@pwragent/shared/contracts/pwf3-schema";
import { sample } from "@pwragent/shared/contracts/__tests__/pwf3-minimal-request";
import { tuple } from "../../pwf3-navigation/wire";

// A negotiated version can change the selected projection even when the
// encoded request and the declared operation do not change.
const roots = tuple(2, tuple("roots"));
const inventory = tuple(1, tuple("lens", "summary", tuple("inventory")));
const subscription = (scope: DetCbor) => tuple(1, "collection", scope, tuple(1, 0));
export const navigationCases = {
  directory: ["directory", tuple("visible"), 2],
  peers: ["collection.read", tuple(13, tuple("visible")), 2],
  inventory: ["collection.read", inventory, 3],
  projects: ["collection.read", roots, 5],
  launch: ["collection.read", tuple(2, tuple("roots", true)), 5],
  todos: ["collection.read", tuple(11, tuple("feed", "connect")), 5],
  inventoryStream: ["events.subscribe", subscription(inventory), 3],
  projectStream: ["events.subscribe", subscription(roots), 5],
} as const;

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
