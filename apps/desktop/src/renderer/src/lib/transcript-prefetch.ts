import { useLayoutEffect, useMemo } from "react";

type Read = () => Promise<unknown>;

// IPC does not support aborting a dispatched read. Stop waiting work at once
// and let any caller expanding the row join the already-dispatched promise.
const waiting = new Set<() => void>();
let active = 0;
function pump() {
  while (active < 3 && waiting.size) {
    const next = waiting.values().next().value!;
    waiting.delete(next);
    next();
  }
}

export function createTranscriptIntent(reads: readonly Read[]) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const queued = new Set<() => void>();
  const cancel = () => {
    clearTimeout(timer);
    timer = undefined;
    for (const job of queued) waiting.delete(job);
    queued.clear();
  };
  const start = () => {
    if (!reads.length || timer !== undefined) return;
    timer = setTimeout(() => {
      for (const read of reads) {
        const job = () => {
          queued.delete(job);
          active++;
          void Promise.resolve().then(read).catch(() => undefined).finally(() => {
            active--;
            pump();
          });
        };
        queued.add(job);
        waiting.add(job);
      }
      pump();
    }, 80);
  };
  return { onPointerEnter: start, onFocus: start, onPointerLeave: cancel, onBlur: cancel };
}

export function useTranscriptIntent(reads: readonly Read[]) {
  const intent = useMemo(() => createTranscriptIntent(reads), [reads]);
  useLayoutEffect(() => intent.onBlur, [intent]);
  return intent;
}

// Each transport owns its payloads. Only successful reads enter the bounded
// cache, so eviction never duplicates an in-flight read and failures can retry.
export function createTranscriptReadCache<T>(cacheable?: (value: T) => boolean) {
  const scopes = new WeakMap<object, { values: Map<string, T>; pending: Map<string, Promise<T>> }>();
  return {
    peek: (scope: object | undefined, key: string) => scope && scopes.get(scope)?.values.get(key),
    read(scope: object, key: string, fetch: () => Promise<T>): Promise<T> {
      let cache = scopes.get(scope);
      if (!cache) {
        cache = { values: new Map(), pending: new Map() };
        scopes.set(scope, cache);
      }
      const { values, pending } = cache;
      const cached = values.get(key);
      if (cached !== undefined) return Promise.resolve(cached);
      const existing = pending.get(key);
      if (existing) return existing;
      const promise = Promise.resolve().then(fetch).then((value) => {
        if (cacheable && !cacheable(value)) return value;
        values.set(key, value);
        if (values.size > 32) values.delete(values.keys().next().value!);
        return value;
      }).finally(() => pending.delete(key));
      pending.set(key, promise);
      return promise;
    },
  };
}
