import type { DetCbor } from "../pwf3";
import type { Descriptor } from "../pwf3-schema";

// Exercise every declared request through the same dispatch and authorization
// path. Construct minimal values from descriptors, independently of the parser.
export function sample(d: Descriptor): DetCbor {
  switch (d.kind) {
    case "enum": return d.values[0];
    case "integer": return d.min;
    case "bigint": return BigInt(d.min);
    case "text": return "x".repeat(d.min);
    case "bytes": return new Uint8Array(d.min);
    case "boolean": return false;
    case "array": return Array.from({ length: d.min }, () => sample(d.item));
    case "map": return new Map();
    case "pair": return [sample(d.first), sample(d.second)];
    case "union": return sample(d.variants[0]);
    case "tagged": return sample(d.cases[0][1]);
    case "ref":
      if (d.name === "decimal") return "1";
      if (d.name === "approval evidence") return new Map([[2, []]]);
      if (d.name === "null") return null;
      throw new Error(d.name);
    case "refine":
      // Both destinations are optional fields, and exactly one is present.
      if (d.name === "one destination" && d.type.kind === "record") {
        return new Map([[1, sample(d.type.fields[0].type)], [2, sample(d.type.fields[1].type)]]);
      }
      // A push names its call and line, and carries one of the optional changes.
      if (d.name === "one change" && d.type.kind === "record") {
        return new Map(d.type.fields.slice(0, 4).map(field => [field.key, sample(field.type)]));
      }
      return d.name === "backend" ? "codex" : sample(d.type);
    case "record": {
      const entries = new Map<number, DetCbor>();
      for (const field of d.fields) {
        if (!field.optional) entries.set(field.key, sample(field.type));
      }
      return entries;
    }
    default: throw Error(d.kind);
  }
}
