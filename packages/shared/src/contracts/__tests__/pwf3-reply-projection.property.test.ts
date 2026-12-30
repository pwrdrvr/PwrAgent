import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { commands, queries } from "../pwf3-registry";
import {
  array, enumeration, literal, optional, projectValue, refine, SchemaError, struct, text, u53, union, type Descriptor, type Schema,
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
        // A receipt stores the projected value and encodes it again.
        expect(strict(schema, projected.value)?.wire, name).toEqual(clean.wire);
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

  // git.preflight has an older form with just the policy. Skipping the
  // proposal once costs fewer *paths* than ignoring two extra leaf fields.
  it("retains a registered subtree even when every level contains local metadata", () => {
    const policy = struct({ method: literal("squash") });
    const limited = struct({ policy });
    const proposal = struct({ expected: struct({ head: text(8, 1) }) });
    const full = struct({ policy, proposal });
    const clean = { policy: { method: "squash" }, proposal: { expected: { head: "a" } } };
    const drift = (head: unknown) => ({
      policy: { ...clean.policy, local: true },
      proposal: { expected: { head, local: true }, local: true },
    });
    for (const schema of [union(limited, full), union(full, limited)]) {
      const reply = projectValue(schema, drift("a"));
      expect(reply.value).toEqual(clean);
      expect(reply.wire).toEqual(strict(full, clean)?.wire);
      expect(reply.dropped.sort()).toEqual(["policy.local", "proposal.expected.local", "proposal.local"]);
      expect(() => projectValue(schema, drift(-1))).toThrow(SchemaError);
      expect(projectValue(schema, { policy: { method: "squash", local: 1 } }).value).toEqual({ policy: clean.policy });
    }
  });

  // Found by corrupting every registered leaf of every reply: a checkout status
  // with one bad value matched the variant that holds only a receipt.
  it("never leaves out a registered field because its value is invalid", () => {
    const receipt = { outcome: "accepted" };
    const reply = (status: object) => ({ items: [], authorityReply: { operation: "status", status } });
    const queued = { receipt, state: "queued", position: 1, durationMs: 5 };
    const { result } = queries["checkout.discovery"];
    expect(projectValue(result, reply({ ...queued, local: 1 })))
      .toMatchObject({ value: reply(queued), dropped: ["authorityReply.status.local"] });
    for (const bad of [{ state: "a state added next year" }, { position: -1 }, { durationMs: 1.5 }]) {
      expect(() => projectValue(result, reply({ ...queued, ...bad }))).toThrow(SchemaError);
    }
  });

  // The union's own child was once the only level compared with the drift.
  it("refuses an invalid registered field at any depth below a union", () => {
    const id = text(8, 1);
    const smaller = struct({ id });
    const larger = struct({ id, count: u53 });
    expect(() => projectValue(union(struct({ node: smaller }), struct({ node: larger })), { node: { id: "x", count: -1 } }))
      .toThrow(SchemaError);
    const ordered = refine(struct({ id, low: u53, high: u53 }), "ordered", ({ low, high }) => low <= high);
    fc.assert(fc.property(
      fc.array(fc.constantFrom("node", "rows"), { maxLength: 4 }), fc.boolean(), fc.boolean(), fc.boolean(),
      (levels, first, constrained, valid) => {
        const nest = (leaf: Schema) => levels.reduce<Schema>((inner, level) =>
          level === "rows" ? array(struct({ rows: inner }), 4) : struct({ node: inner }), leaf);
        const wrap = (leaf: object) => levels.reduce<unknown>((inner, level) =>
          level === "rows" ? [{ rows: inner }] : { node: inner }, leaf);
        const [a, b] = [nest(smaller), nest(constrained ? ordered : larger)];
        const schema = first ? union(a, b) : union(b, a);
        const kept = constrained ? { id: "x", low: 1, high: valid ? 2 : 0 } : { id: "x", count: valid ? 1 : -1 };
        const project = () => projectValue(schema, wrap({ ...kept, local: 1 }));
        if (valid) expect(project().value).toEqual(wrap(kept));
        else expect(project).toThrow(SchemaError);
        // A field that no variant registers is still only drift.
        expect(projectValue(schema, wrap({ id: "x", local: 1 })).value).toEqual(wrap({ id: "x" }));
      },
    ), { numRuns: 100 });
  });

  it("does work in proportion to the rows, and names each field once", () => {
    let visits = 0;
    const id = text(8, 1);
    const counted: typeof id = { ...id, parse(...args) { visits++; return id.parse(...args); } };
    const rows = array(union(struct({ a: counted }), struct({ a: counted, b: optional(u53) })), 4000);
    const cost = (length: number) => {
      visits = 0;
      const extra = Object.fromEntries(Array.from({ length: 4 }, (_, i) => ["local" + i, i]));
      const { dropped } = projectValue(union(rows, struct({ rows })), Array.from({ length }, () => ({ a: "x", ...extra })));
      expect(dropped).toEqual(["local0", "local1", "local2", "local3"]);
      return visits;
    };
    const base = cost(1000);
    expect([cost(2000), cost(4000)]).toEqual([base * 2, base * 4]);
  });

  it("still refuses a value the wire cannot represent, and leaves later encoding strict", () => {
    const row = struct({ id: text(4, 1) });
    expect(() => projectValue(row, { id: "too long", local: 1 })).toThrow(SchemaError);
    expect(() => projectValue(row, { local: 1 })).toThrow(SchemaError);
    expect(strict(row, { id: "ok", local: 1 })).toBeUndefined();
  });
});
