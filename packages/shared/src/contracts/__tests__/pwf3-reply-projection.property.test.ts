import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { commands, queries } from "../pwf3-registry";
import {
  enumeration, literal, optional, projectValue, SchemaError, struct, text, u53, union, type Descriptor, type Schema,
} from "../pwf3-schema";

const LOCAL = "addedLocally";

// Values that satisfy a named constraint its descriptor cannot express.
const refined: Record<string, unknown> = {
  backend: "codex",
  // Keyed settings are described as sorted pairs and written as an object.
  "ordered unique keys": {},
};

// The smallest value a descriptor allows, with every optional field present.
// With `drift`, every record also carries a field no schema registers.
function sample(type: Descriptor, drift: boolean, choice: number, depth = 0): unknown {
  const next = (inner: Descriptor) => sample(inner, drift, choice, depth + 1);
  switch (type.kind) {
    case "integer": return Math.max(type.min, 0);
    case "bigint": return BigInt(type.min) > 0n ? BigInt(type.min) : 0n;
    case "text": return "a".repeat(Math.max(type.min, 1));
    case "bytes": return new Uint8Array(type.min);
    case "boolean": return true;
    case "enum": return type.values[0];
    // Dictionaries are described as an array of pairs and written as an object.
    case "array": return type.item.kind === "pair" && type.item.first.kind === "text" ? {} : Array.from({ length: Math.max(type.min, 1) }, () => next(type.item));
    case "map": return new Map([[1, next(type.item)]]);
    case "pair": return [next(type.first), next(type.second)];
    case "record": return {
      ...Object.fromEntries(type.fields.filter(field => !field.optional || (choice < 6 && depth < 6))
        .map(field => [field.name, next(field.type)])),
      ...(drift ? { [LOCAL]: "stays here" } : {}),
    };
    case "union": return next(type.variants[choice % type.variants.length]);
    case "tagged": {
      const [tag, variant] = type.cases[choice % type.cases.length];
      return { ...next(variant) as object, [type.name]: tag };
    }
    case "refine": return Object.hasOwn(refined, type.name) ? refined[type.name] : next(type.type);
    case "recursive": return next(type.type);
    case "ref": return type.name === "decimal" ? 0 : null;
  }
}

function strict(schema: Schema, value: unknown) {
  try {
    return schema.parse(value, "encode", []);
  } catch (error) {
    if (error instanceof SchemaError) return undefined;
    throw error;
  }
}

const replies: [string, Schema][] = [
  ...Object.entries(commands).map(([tag, { result }]) => ["command " + tag, result as Schema] as [string, Schema]),
  ...Object.entries(queries).map(([tag, { result }]) => ["query " + tag, result as Schema] as [string, Schema]),
];

describe("owner replies", () => {
  it("send the same bytes when any record gains a local field, for every registered operation", () => {
    const skipped: string[] = [];
    let drifted = 0;
    for (const [name, schema] of replies) {
      const type = schema.describe();
      let covered = false;
      for (let choice = 0; choice < 12; choice++) {
        const clean = strict(schema, sample(type, false, choice));
        if (!clean) continue;
        covered = true;
        const value = sample(type, true, choice);
        if (strict(schema, value)) continue;
        const projected = projectValue(schema, value);
        expect(projected.wire, name).toEqual(clean.wire);
        expect(projected.dropped.every(path => path.endsWith(LOCAL)), name).toBe(true);
        expect(projected.dropped.length, name).toBeGreaterThan(0);
        drifted++;
      }
      if (!covered) skipped.push(name);
    }
    expect(drifted).toBeGreaterThan(replies.length / 2);
    expect(skipped).toEqual([]);
  });

  const variants = union(
    struct({ kind: literal("a"), id: text(8, 1) }),
    struct({ kind: literal("b"), id: text(8, 1), count: optional(u53) }),
    struct({ kind: enumeration("a", "b"), id: text(8, 1), note: optional(text(8)) }),
  );

  it("keeps every registered field, whatever else the value carries", () => {
    fc.assert(fc.property(
      fc.constantFrom("a", "b"), fc.string({ minLength: 1, maxLength: 2, unit: "grapheme-ascii" }),
      fc.option(fc.nat(), { nil: undefined }),
      fc.dictionary(fc.constantFrom("x", "y", "z"), fc.jsonValue()),
      (kind, id, count, extra) => {
        const registered = { kind, id, ...(kind === "b" && count !== undefined ? { count } : {}) };
        const { value, dropped } = projectValue(variants, { ...extra, ...registered });
        expect(value).toEqual(registered);
        expect(new Set(dropped)).toEqual(new Set(Object.keys(extra)));
      },
    ), { numRuns: 100 });
  });

  it("takes the union variant that keeps the most", () => {
    expect(projectValue(variants, { kind: "a", id: "1", note: "n", local: 1 }))
      .toMatchObject({ value: { kind: "a", id: "1", note: "n" }, dropped: ["local"] });
  });

  it("still refuses a value the wire cannot represent, and leaves later encoding strict", () => {
    const row = struct({ id: text(4, 1) });
    expect(() => projectValue(row, { id: "too long", local: 1 })).toThrow(SchemaError);
    expect(() => projectValue(row, { local: 1 })).toThrow(SchemaError);
    expect(strict(row, { id: "ok", local: 1 })).toBeUndefined();
  });
});
