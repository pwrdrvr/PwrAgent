import { useCallback, useState } from "react";

/** The per-instance actions on a Federation instance row. */
export type InstanceAction = "role" | "icon" | "revoke" | "shortName";

/**
 * The last failure of each action on each instance, such as a peer's role
 * change. Requests for different instances overlap, so each one sets and
 * clears only its own entry: acting on one peer never hides another peer's
 * failure, as a single section-wide error did.
 */
export function useActionErrors() {
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const fail = useCallback((action: InstanceAction, id: string, cause: unknown) => {
    const message = cause instanceof Error ? cause.message : String(cause);
    setErrors((current) => new Map(current).set(errorKey(action, id), message));
  }, []);
  const clear = useCallback((action: InstanceAction, id: string) => {
    setErrors((current) => {
      const key = errorKey(action, id);
      if (!current.has(key)) return current;
      const next = new Map(current);
      next.delete(key);
      return next;
    });
  }, []);
  return {
    get: (action: InstanceAction, id: string) => errors.get(errorKey(action, id)),
    fail,
    clear,
  };
}

// The action names hold no colon, so the first one splits the key.
function errorKey(action: InstanceAction, id: string): string {
  return `${action}:${id}`;
}
