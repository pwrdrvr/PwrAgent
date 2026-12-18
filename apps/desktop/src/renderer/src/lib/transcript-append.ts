// The producer records how much of its immutable input the result retains.
const prefixes = new WeakMap<readonly unknown[], { base: WeakRef<readonly unknown[]>; length: number }>();

export function recordTranscriptPrefix<T>(base: readonly T[], result: T[], length: number): T[] {
  prefixes.set(result, { base: new WeakRef(base), length });
  return result;
}

export function recordTranscriptAppend<T>(base: readonly T[], result: T[]): T[] {
  return recordTranscriptPrefix(base, result, base.length);
}

export function isRecordedTranscriptAppend(base: readonly unknown[], result: readonly unknown[]): boolean {
  const prefix = prefixes.get(result);
  return result.length > base.length && prefix?.length === base.length && prefix.base.deref() === base;
}

export function commonTranscriptPrefixLength(left: readonly unknown[], right: readonly unknown[]): number {
  if (left === right) return left.length;
  const a = prefixes.get(left);
  const b = prefixes.get(right);
  const leftBase = a?.base.deref();
  if (a && leftBase === right) return a.length;
  if (!b) return 0;
  const rightBase = b.base.deref();
  if (rightBase === left) return b.length;
  return a && leftBase && leftBase === rightBase ? Math.min(a.length, b.length) : 0;
}

// A dense, read-only Array view with a captured length. A zero-length proxy
// target avoids allocating a history-sized array of holes for each snapshot.
export function transcriptArrayView<T>(
  length: number,
  at: (index: number) => T | undefined,
  method?: (key: PropertyKey) => unknown,
): T[] {
  const indexOf = (key: PropertyKey) => typeof key === "string" && /^(0|[1-9]\d*)$/.test(key) ? Number(key) : -1;
  return new Proxy<T[]>([], {
    get(target, key, receiver) {
      if (key === "length") return length;
      const index = indexOf(key);
      if (index >= 0) return index < length ? at(index) : undefined;
      return method?.(key) ?? Reflect.get(target, key, receiver);
    },
    has(target, key) {
      const index = indexOf(key);
      return index >= 0 ? index < length : Reflect.has(target, key);
    },
    ownKeys: () => [...Array.from({ length }, (_, i) => String(i)), "length"],
    getOwnPropertyDescriptor(target, key) {
      if (key === "length") return { ...Object.getOwnPropertyDescriptor(target, key)!, value: length };
      const index = indexOf(key);
      return index >= 0 && index < length
        ? { configurable: true, enumerable: true, value: at(index), writable: false }
        : Reflect.getOwnPropertyDescriptor(target, key);
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
    preventExtensions: () => false,
  });
}

// A fork from an older React render gets separate storage. Linear appends
// share the backing array, while older readers retain their original bounds.
const storage = new WeakMap<readonly unknown[], unknown[]>();
export function appendTranscriptSnapshot<T>(base: readonly T[], suffix: readonly T[]): T[] {
  const previous = storage.get(base) as T[] | undefined;
  const values = previous?.length === base.length ? previous : base.slice();
  for (const item of suffix) values.push(item);
  const view = transcriptArrayView(values.length, index => values[index]);
  storage.set(view, values);
  return recordTranscriptAppend(base, view);
}

// Keep repeated tail replacements one proxy hop deep regardless of delta count.
const tailOrigins = new WeakMap<readonly unknown[], readonly unknown[]>();
export function replaceTranscriptTail<T>(base: readonly T[], tail: T): T[] {
  if (base.length === 0) return [tail];
  const lastIndex = base.length - 1;
  const recorded = tailOrigins.get(base);
  const origin = recorded?.length === base.length ? (recorded as readonly T[]) : base;
  const view = transcriptArrayView(base.length, index => (index === lastIndex ? tail : origin[index]));
  tailOrigins.set(view, origin);
  return recordTranscriptPrefix(base, view, lastIndex);
}

const turnEntryScanners = new WeakMap<
  readonly unknown[],
  (turnId: string) => Iterable<unknown>
>();

export function registerTranscriptTurnScanner<T>(
  entries: readonly T[],
  entriesForTurn: (turnId: string) => Iterable<T>,
): void {
  turnEntryScanners.set(entries, entriesForTurn);
}

export function entriesForTranscriptTurn<T>(
  entries: readonly T[],
  turnId: string,
): Iterable<T> | undefined {
  return turnEntryScanners.get(entries)?.(turnId) as Iterable<T> | undefined;
}
