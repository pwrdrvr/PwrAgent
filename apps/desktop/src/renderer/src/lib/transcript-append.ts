// The producer records the exact immutable input it extended. A stale render,
// a fork of that input, or a replacement of the same length cannot match.
const appendBases = new WeakMap<readonly unknown[], WeakRef<readonly unknown[]>>();

export function recordTranscriptAppend<T>(base: readonly T[], result: T[]): T[] {
  appendBases.set(result, new WeakRef(base));
  return result;
}

export function isRecordedTranscriptAppend(base: readonly unknown[], result: readonly unknown[]): boolean {
  return result.length > base.length && appendBases.get(result)?.deref() === base;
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
