import fc from "fast-check";

/**
 * Exhaustive switch guard. Reaching this at compile time means a union variant
 * is missing a case; reaching it at runtime throws an actionable error.
 */
export function assertNever(value: never, context = "Unhandled variant"): never {
  throw new Error(`${context}: ${JSON.stringify(value)}`);
}

/**
 * Maps every key of `T` (including optional keys via `Required<T>`) to a
 * `fast-check` arbitrary producing a populated value of `NonNullable<T[K]>`.
 *
 * Adding any new field to `T` fails TypeScript compilation on every
 * `SchemaArbitrary<T>` until the test generator populates it, so boundary
 * round-trip and parity properties automatically exercise new fields.
 */
export type SchemaArbitrary<T extends Record<string, unknown>> = {
  [K in keyof Required<T>]: fc.Arbitrary<NonNullable<T[K]>>;
};

export function schemaCompleteRecord<T extends Record<string, unknown>>(
  spec: SchemaArbitrary<T>,
  options: {
    /**
     * When true (default), every optional field is always populated so silent
     * field drops fail deterministically on run 1.
     */
    alwaysPopulate?: boolean;
    /** Explicit optional keys (only needed when `alwaysPopulate` is false). */
    optionalKeys?: readonly (keyof T)[];
  } = {},
): fc.Arbitrary<T> {
  if (options.alwaysPopulate !== false) {
    return fc.record(spec) as unknown as fc.Arbitrary<T>;
  }
  const optional = new Set<PropertyKey>(options.optionalKeys ?? []);
  const recordSpec: Record<string, fc.Arbitrary<unknown>> = {};
  for (const key of Object.keys(spec) as (keyof T & string)[]) {
    const arb = spec[key];
    recordSpec[key] = optional.has(key) ? fc.option(arb, { nil: undefined }) : arb;
  }
  return fc.record(recordSpec).map((raw) => {
    const clean: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value !== undefined) {
        clean[key] = value;
      }
    }
    return clean as T;
  });
}
