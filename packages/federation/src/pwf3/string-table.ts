import { check } from "./cbor";

// Construct once per frame. Only schema-designated ID fields use references.
export class StringTable {
  private readonly indices = new Map<string, number>();

  intern(id: string): number {
    const index = this.indices.get(id) ?? this.indices.size;
    this.indices.set(id, index);
    return index;
  }

  entries(): string[] {
    return [...this.indices.keys()];
  }
}

export function resolveId(table: readonly string[], ref: number | string): string {
  if (typeof ref === "string") return ref;
  check(Number.isInteger(ref) && ref >= 0 && ref < table.length && typeof table[ref] === "string");
  return table[ref];
}
