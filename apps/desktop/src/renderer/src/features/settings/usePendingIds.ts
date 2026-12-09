import { useCallback, useState } from "react";

/**
 * The ids whose action is in flight, such as the peers with a role change
 * pending. Each request adds and removes only its own id, so one row's
 * request settling never clears another row's pending state, as a single
 * "pending id" slot did.
 */
export function usePendingIds() {
  const [ids, setIds] = useState<ReadonlySet<string>>(() => new Set());
  const start = useCallback((id: string) => {
    setIds((current) => current.has(id) ? current : new Set(current).add(id));
  }, []);
  const settle = useCallback((id: string) => {
    setIds((current) => {
      if (!current.has(id)) return current;
      const next = new Set(current);
      next.delete(id);
      return next;
    });
  }, []);
  return { has: (id: string) => ids.has(id), start, settle };
}
