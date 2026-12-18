import {
  createContext,
  useContext,
  useLayoutEffect,
  useReducer,
  useRef,
  useSyncExternalStore,
} from "react";

/**
 * The images a message's Markdown actually rendered where they are written,
 * keyed by normalized file path. The message's image strip leaves exactly
 * these out, so an image shows once: in place, or in the strip.
 *
 * Only the renderer knows what renders. Math, GFM footnotes and the other
 * remark plugins decide whether `![alt](path)` becomes an image, so a parse
 * outside the renderer can only estimate it.
 *
 * Subscribers read a version number, so a burst of registrations costs O(1)
 * per notification; the key set is built once per render that reads it.
 */
export type PlacedImageStore = {
  register: (key: string) => () => void;
  subscribe: (listener: () => void) => () => void;
  getVersion: () => number;
  /** The registered keys; the same set until the version changes. */
  keys: () => ReadonlySet<string>;
};

export function createPlacedImageStore(): PlacedImageStore {
  const counts = new Map<string, number>();
  const listeners = new Set<() => void>();
  let version = 0;
  let keys: { version: number; keys: ReadonlySet<string> } | undefined;
  const changed = () => {
    version += 1;
    for (const listener of listeners) listener();
  };
  return {
    register: (key) => {
      const count = counts.get(key) ?? 0;
      counts.set(key, count + 1);
      if (count === 0) changed();
      let registered = true;
      return () => {
        if (!registered) return;
        registered = false;
        const remaining = (counts.get(key) ?? 1) - 1;
        if (remaining > 0) {
          counts.set(key, remaining);
        } else {
          counts.delete(key);
          changed();
        }
      };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getVersion: () => version,
    keys: () => {
      if (keys?.version !== version) keys = { version, keys: new Set(counts.keys()) };
      return keys.keys;
    },
  };
}

export const PlacedImageStoreContext = createContext<PlacedImageStore | undefined>(undefined);

/** Reports a placed image while it is rendered. */
export function useRegisterPlacedImage(key: string | undefined): void {
  const store = useContext(PlacedImageStoreContext);
  useLayoutEffect(() => (key && store ? store.register(key) : undefined), [key, store]);
}

/**
 * The placed image keys a message's strip leaves out. The first render uses
 * `estimate`, since nothing has rendered yet; from then on it is what the
 * Markdown rendered. A wrong estimate is corrected before the browser paints.
 */
export function usePlacedImageKeys(
  store: PlacedImageStore,
  estimate: ReadonlySet<string>,
): ReadonlySet<string> {
  useSyncExternalStore(store.subscribe, store.getVersion);
  // Built once per version, however many registrations notified.
  const rendered = store.keys();
  const mounted = useRef(false);
  const [, forceRender] = useReducer((count: number) => count + 1, 0);
  useLayoutEffect(() => {
    if (mounted.current) return;
    mounted.current = true;
    // The Markdown's layout effects ran first and registered what rendered.
    if (!sameKeys(store.keys(), estimate)) forceRender();
  });
  useLayoutEffect(() => () => {
    mounted.current = false;
  }, []);
  return mounted.current ? rendered : estimate;
}

function sameKeys(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const key of left) {
    if (!right.has(key)) return false;
  }
  return true;
}
