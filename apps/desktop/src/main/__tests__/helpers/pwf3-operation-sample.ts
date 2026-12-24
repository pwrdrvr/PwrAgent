import type { Descriptor } from "@pwragent/shared/contracts/pwf3-schema";

// Construct a minimum example from the supplied version of the registry.
export function sample(d: Descriptor, field = ""): unknown {
  switch (d.kind) {
    case "integer": return Math.max(d.min, 0);
    case "bigint": return BigInt(d.min) > 0n ? BigInt(d.min) : 0n;
    case "boolean": return false;
    case "bytes": return Buffer.alloc(d.min);
    case "enum": return d.values[0];
    case "text": return field === "backend" ? "codex" : field === "owner" ? "owner" : "a".repeat(Math.max(1, d.min));
    case "array": return Array.from({ length: d.min }, () => sample(d.item));
    case "map": return new Map();
    case "record": return Object.fromEntries(d.fields.filter(f => !f.optional).map(f => [f.name, sample(f.type, f.name)]));
    case "tagged": return sample(d.cases[0][1]);
    case "union": return sample(d.variants[0]);
    case "pair": return [sample(d.first), sample(d.second)];
    case "refine":
    case "recursive": return sample(d.type, field);
    case "ref":
      if (d.name === "decimal") return 1;
      throw new Error(d.name);
  }
}
