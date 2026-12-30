import type { DetCbor, Pwf3IpcResult } from "./pwf3";

// Transport owns framing, canonical CBOR and byte accounting. Schemas consume
// expanded maps and emit sorted maps. The byte entry point also checks that a
// decoder didn't silently normalize e.g. a duplicate key or a nonminimal head.
export interface CanonicalCodec {
  encodeCbor: (value: DetCbor) => Uint8Array;
  decodeCbor: (bytes: Uint8Array) => Pwf3IpcResult<DetCbor>;
}

type Path = readonly (number | string)[];
type Issue = "type" | "range" | "missing" | "unknown" | "tag" | "canonical" | "depth" | "constraint";

export class SchemaError extends Error {
  readonly issue: Issue;
  readonly path: Path;
  readonly expected: string;

  constructor(issue: Issue, path: Path, expected: string) {
    super(`$${path.map(key => "." + key).join("")} (${issue}) expected ${expected}`);
    this.issue = issue;
    this.path = path;
    this.expected = expected;
  }
}

function fail(issue: Issue, path: Path, expected: string): never {
  throw new SchemaError(issue, path, expected);
}

type Scalar = string | number | boolean;
export type Descriptor =
  | { kind: "integer"; min: number; max: number }
  | { kind: "bigint"; min: string; max: string }
  | { kind: "text" | "bytes"; min: number; max: number }
  | { kind: "boolean" }
  | { kind: "enum"; values: readonly Scalar[] }
  | { kind: "array"; item: Descriptor; min: number; max: number }
  | { kind: "map"; item: Descriptor; maxKey: number; max: number }
  | { kind: "pair"; first: Descriptor; second: Descriptor }
  | { kind: "record"; open: boolean; fields: {
    key: number; name: string; optional: boolean; type: Descriptor;
  }[] }
  | { kind: "union"; variants: Descriptor[] }
  | { kind: "tagged"; key: number; name: string; cases: [Scalar, Descriptor][] }
  | { kind: "refine" | "recursive"; name: string; type: Descriptor }
  | { kind: "ref"; name: string };

interface Parsed<T> {
  value: T;
  wire: DetCbor;
}
type Mode = "encode" | "decode";
export interface Schema<T = unknown> {
  parse: (input: unknown, mode: Mode, path: Path) => Parsed<T>;
  describe: () => Descriptor;
}
export type Infer<S> = S extends Schema<infer T> ? T : never;

// Resolve a projection once when declaring a binding. A spelling change
// fails type checking and a key change follows the very same record as parse.
export function recordKeys<T, K extends keyof T & string>(schema: Schema<T>, ...names: K[]): Readonly<Record<K, number>> {
  let record = schema.describe();
  while (record.kind === "refine") record = record.type;
  if (record.kind !== "record") throw TypeError("expected record");
  const keys = {} as Record<K, number>;
  for (const name of names) {
    const field = record.fields.find(field => field.name === name);
    if (!field) throw RangeError("missing field " + name);
    keys[name] = field.key;
  }
  return keys;
}

export function serializeSchema(schema: Schema): string {
  return JSON.stringify(schema.describe());
}

export function encodeValue<T>(schema: Schema<T>, value: NoInfer<T>): DetCbor {
  return schema.parse(value, "encode", []).wire;
}

export function decodeValue<T>(schema: Schema<T>, value: unknown): T {
  return schema.parse(value, "decode", []).value;
}

// Parsing is synchronous. Strict encoding and all decoding leave this unset.
// Count registered fields during the parse. A single omitted parent can hide
// an entire valid subtree with many local extensions.
function projection() {
  return { kept: 0, dropped: new Set<string>() };
}
let projecting: ReturnType<typeof projection> | undefined;

function fieldPath(path: Path) {
  return path.filter(part => typeof part === "string").join(".");
}

/**
 * Encode a value this process already owns, such as a finished command's
 * result. The local types can carry more than the wire does. A field with no
 * registered key stays here, and its name is returned so the caller can report
 * the drift. The bytes always satisfy the closed schema.
 *
 * Never use this for a request. Dropping a condition the caller asked for
 * would change what the owner does, so requests keep failing closed.
 */
export function projectValue<T>(schema: Schema<T>, value: unknown): Parsed<T> & { dropped: string[] } {
  try {
    return { ...schema.parse(value, "encode", []), dropped: [] };
  } catch (error) {
    if (!(error instanceof SchemaError)) throw error;
  }
  const outer = projecting;
  const trial = projection();
  projecting = trial;
  try {
    return { ...schema.parse(value, "encode", []), dropped: [...trial.dropped] };
  } finally {
    projecting = outer;
  }
}

export function encodeCanonical<T>(codec: CanonicalCodec, schema: Schema<T>, value: NoInfer<T>) {
  const wire = encodeValue(schema, value);
  try {
    return codec.encodeCbor(wire);
  } catch {
    return fail("canonical", [], "encodable CBOR within frame budget");
  }
}

export function decodeCanonical<T>(codec: CanonicalCodec, schema: Schema<T>, bytes: Uint8Array): T {
  try {
    const decoded = codec.decodeCbor(bytes);
    if (decoded.ok) {
      const canonical = codec.encodeCbor(decoded.value);
      if (canonical.length === bytes.length && canonical.every((b, i) => bytes[i] === b)) {
        return decodeValue(schema, decoded.value);
      }
    }
  } catch (error) {
    if (error instanceof SchemaError) throw error;
  }
  return fail("canonical", [], "deterministic CBOR");
}

function scalar<T extends DetCbor>(
  descriptor: Descriptor,
  check: (input: unknown, mode: Mode, path: Path) => T,
): Schema<T> {
  return {
    describe: () => descriptor,
    parse(input, mode, path) {
      const value = check(input, mode, path);
      return { value, wire: value };
    },
  };
}

export function integer(min: number, max: number) {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min > max) throw RangeError();
  return scalar({ kind: "integer", min, max }, (v, _, p) =>
    typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max
      ? v : fail("range", p, `integer ${min}..${max}`));
}

export const u8 = integer(0, 255);
export const u16 = integer(0, 65535);
export const u32 = integer(0, 0xffffffff);
export const u53 = integer(0, Number.MAX_SAFE_INTEGER);

export function bigint(min = -(1n << 64n), max = (1n << 64n) - 1n) {
  if (min < -(1n << 64n) || max >= 1n << 64n || min > max) throw RangeError();
  return scalar({ kind: "bigint", min: String(min), max: String(max) }, (v, mode, p) => {
    const n = mode === "decode" && typeof v === "number" && Number.isSafeInteger(v) ? BigInt(v) : v;
    return typeof n === "bigint" && n >= min && n <= max
      ? n : fail("range", p, `bigint ${min}..${max}`);
  });
}
export const u64 = bigint(0n);
export const bool = scalar({ kind: "boolean" }, (v, _, p) =>
  typeof v === "boolean" ? v : fail("type", p, "boolean"));

function bounds(min: number, max: number) {
  if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < 0 || min > max) throw RangeError();
  return { min, max };
}

export function text(max: number, min = 0) {
  return scalar({ kind: "text", ...bounds(min, max) }, (v, _, p) => {
    if (typeof v !== "string" || v.length > max || /[\uD800-\uDFFF]/u.test(v)) {
      return fail("type", p, "bounded Unicode text");
    }
    let size = 0;
    for (const char of v) {
      const cp = char.codePointAt(0)!;
      size += cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
      if (size > max) break;
    }
    return size >= min && size <= max ? v : fail("range", p, `${min}..${max} UTF-8 bytes`);
  });
}

export function bytes(max: number, min = 0) {
  return scalar({ kind: "bytes", ...bounds(min, max) }, (v, _, p) =>
    v instanceof Uint8Array && v.length >= min && v.length <= max
      ? v : fail("range", p, `${min}..${max} bytes`));
}

export function enumeration<const T extends Scalar>(...values: T[]): Schema<T> {
  if (!values.length || new Set(values).size !== values.length) throw RangeError();
  for (const v of values) {
    if (typeof v === "number" && !Number.isSafeInteger(v)) throw RangeError();
    if (typeof v === "string") text(Number.MAX_SAFE_INTEGER).parse(v, "encode", []);
  }
  return scalar({ kind: "enum", values }, (v, _, p) =>
    values.find(item => item === v) ?? fail("tag", p, values.join(" | ")));
}
export function literal<const T extends Scalar>(value: T) {
  return enumeration(value);
}

export function array<T>(item: Schema<T>, max: number, min = 0): Schema<T[]> {
  bounds(min, max);
  return {
    describe: () => ({ kind: "array", item: item.describe(), min, max }),
    parse(input, mode, path) {
      if (!Array.isArray(input) || input.length < min || input.length > max) {
        return fail("range", path, `array of ${min}..${max} items`);
      }
      const value: T[] = [];
      const wire: DetCbor[] = [];
      for (let i = 0; i < input.length; i++) {
        const parsed = item.parse(input[i], mode, [...path, i]);
        value.push(parsed.value);
        wire.push(parsed.wire);
      }
      return { value, wire };
    },
  };
}

export function pair<A, B>(first: Schema<A>, second: Schema<B>): Schema<[A, B]> {
  return {
    describe: () => ({ kind: "pair", first: first.describe(), second: second.describe() }),
    parse(input, mode, path) {
      if (!Array.isArray(input) || input.length !== 2) return fail("type", path, "pair");
      const a = first.parse(input[0], mode, [...path, 0]);
      const b = second.parse(input[1], mode, [...path, 1]);
      return { value: [a.value, b.value], wire: [a.wire, b.wire] };
    },
  };
}

function checkKeys(input: unknown, path: Path, maxKey = Number.MAX_SAFE_INTEGER): Map<number, unknown> {
  if (!(input instanceof Map)) return fail("type", path, "map");
  let last = 0;
  for (const key of input.keys()) {
    if (!Number.isSafeInteger(key) || key <= last || key > maxKey) {
      return fail("canonical", path, "increasing positive keys");
    }
    last = key;
  }
  return input;
}

export function dictionary<T>(item: Schema<T>, maxKey: number, max = maxKey): Schema<Map<number, T>> {
  bounds(max, maxKey);
  return {
    describe: () => ({ kind: "map", item: item.describe(), maxKey, max }),
    parse(input, mode, path) {
      const entries = checkKeys(input, path, maxKey);
      if (entries.size > max) return fail("range", path, "bounded map");
      const value = new Map<number, T>();
      const wire = new Map<number, DetCbor>();
      for (const [k, v] of entries) {
        const child = item.parse(v, mode, [...path, k]);
        value.set(k, child.value);
        wire.set(k, child.wire);
      }
      return { value, wire };
    },
  };
}

export function optional<S extends Schema>(schema: S) {
  return { ...schema, optional: true } as const;
}

type Shape = Record<string, Schema & { optional?: true }>;
type Fields<S extends Shape> = {
  [K in keyof S as S[K] extends { optional: true } ? never : K]: Infer<S[K]>
} & {
  [K in keyof S as S[K] extends { optional: true } ? K : never]?: Infer<S[K]>
};

function object(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && Object.getPrototypeOf(input) === Object.prototype;
}

// RFC ordered field lists use consecutive keys. Supply explicit keys for
// projections with holes. Open records skip extensions only on ingress.
export function struct<S extends Shape>(
  shape: S, keys?: Record<keyof S, number>, open = false,
): Schema<Fields<S>> {
  const fields = Object.entries(shape).map(([name, schema], i) => ({
    name, key: keys ? keys[name] : i + 1, schema,
  })).sort((a, b) => a.key - b.key);
  const known = new Set<number>();
  for (const { key } of fields) {
    if (!Number.isSafeInteger(key) || key <= 0 || known.has(key)) throw RangeError("invalid field key");
    known.add(key);
  }
  return {
    describe: () => ({
      kind: "record", open,
      fields: fields.map(({ key, name, schema }) => ({
        key, name, optional: !!schema.optional, type: schema.describe(),
      })),
    }),
    parse(input, mode, path) {
      const source = mode === "decode" ? checkKeys(input, path) : undefined;
      const local = mode === "encode" && object(input) ? input : undefined;
      if (source) {
        if (!open) for (const key of source.keys()) {
          if (!known.has(key)) fail("unknown", [...path, key], "registered key");
        }
      } else if (local) {
        for (const key of Object.keys(local)) {
          if (Object.hasOwn(shape, key)) continue;
          if (!projecting) fail("unknown", [...path, key], "registered field");
          if (local[key] !== undefined) projecting.dropped.add(fieldPath([...path, key]));
        }
      } else return fail("type", path, "record");
      const value: Record<string, unknown> = {};
      const wire = new Map<number, DetCbor>();
      for (const { name, key, schema } of fields) {
        if (source ? !source.has(key) : !Object.hasOwn(local!, name) || (projecting && local![name] === undefined)) {
          if (schema.optional) continue;
          return fail("missing", [...path, name], "required field");
        }
        const parsed = schema.parse(source ? source.get(key) : local![name], mode, [...path, name]);
        value[name] = parsed.value;
        wire.set(key, parsed.wire);
      }
      if (projecting) projecting.kept += wire.size;
      // Every required field passed its own parser and only declared keys were copied.
      return { value: value as Fields<S>, wire };
    },
  };
}

export function refine<T>(schema: Schema<T>, name: string, test: (value: T) => boolean): Schema<T> {
  return {
    describe: () => ({ kind: "refine", name, type: schema.describe() }),
    parse(input, mode, path) {
      const result = schema.parse(input, mode, path);
      return test(result.value) ? result : fail("constraint", path, name);
    },
  };
}

export function union<T extends readonly Schema[]>(...variants: T): Schema<Infer<T[number]>> {
  return {
    describe: () => ({ kind: "union", variants: variants.map(v => v.describe()) }),
    parse(input, mode, path) {
      let best: SchemaError | undefined;
      // Several variants can accept a value once fields may be left out. Take
      // the one that keeps the most. An exact match leaves out nothing. A field
      // that another variant registers, but whose value it refused, is not
      // drift: leaving it out would send a different answer.
      const outer = projecting;
      let closest: { parsed: Parsed<Infer<T[number]>>; kept: number; dropped: Set<string> } | undefined;
      const refused: { error: SchemaError; dropped: Set<string> }[] = [];
      try {
        for (const schema of variants) {
          const trial = outer && projection();
          projecting = trial;
          try {
            const parsed = schema.parse(input, mode, path) as Parsed<Infer<T[number]>>;
            if (!trial) return parsed;
            if (!trial.dropped.size) {
              if (outer) outer.kept += trial.kept;
              return parsed;
            }
            if (!closest || trial.kept > closest.kept
              || (trial.kept === closest.kept && trial.dropped.size < closest.dropped.size)) {
              closest = { parsed, ...trial };
            }
          } catch (error) {
            if (!(error instanceof SchemaError)) throw error;
            if (trial) refused.push({ error, dropped: trial.dropped });
            if (!best || error.path.length > best.path.length) best = error;
          }
        }
      } finally {
        projecting = outer;
      }
      if (closest && outer) {
        const { dropped } = closest;
        for (const { error, dropped: local } of refused) {
          // The refused value sits in a field that was left out, at any depth.
          for (let end = path.length + 1; end <= error.path.length; end++) {
            if (dropped.has(fieldPath(error.path.slice(0, end)))) throw error;
          }
          if (error.issue !== "constraint") continue;
          // The variant read every field below this record, then refused them
          // together. Only what it left out itself is unregistered there.
          const at = fieldPath(error.path);
          for (const name of dropped) {
            if ((!at || name.startsWith(at + ".")) && !local.has(name)) throw error;
          }
        }
        outer.kept += closest.kept;
        for (const name of dropped) outer.dropped.add(name);
        return closest.parsed;
      }
      throw best ?? new SchemaError("tag", path, "union variant");
    },
  };
}

export function tagged<const T extends readonly (readonly [Scalar, Schema])[]>(
  name: string, key: number, cases: T,
): Schema<Infer<T[number][1]>> {
  const byTag = new Map<Scalar, Schema>(cases);
  if (!cases.length || cases.length !== byTag.size) throw RangeError("duplicate or missing tag");
  return {
    describe: () => ({
      kind: "tagged", name, key,
      cases: cases.map(([tag, schema]) => [tag, schema.describe()]),
    }),
    parse(input, mode, path) {
      const tag: unknown = mode === "decode" && input instanceof Map ? input.get(key)
        : object(input) ? input[name] : undefined;
      const schema = typeof tag === "number" || typeof tag === "string" || typeof tag === "boolean"
        ? byTag.get(tag) : undefined;
      if (!schema) return fail("tag", [...path, name], "registered tag");
      return schema.parse(input, mode, path) as Parsed<Infer<T[number][1]>>;
    },
  };
}

export function recursive<T>(name: string, build: (self: Schema<T>) => Schema<T>): Schema<T> {
  const body: Schema<T> = build({
    describe: () => ({ kind: "ref", name }),
    parse(input, mode, path) {
      if (path.length >= 64) return fail("depth", path, "bounded recursion");
      return body.parse(input, mode, path);
    },
  });
  return { parse: body.parse, describe: () => ({ kind: "recursive", name, type: body.describe() }) };
}
