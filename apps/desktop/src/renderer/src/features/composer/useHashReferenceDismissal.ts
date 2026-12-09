import { useCallback, useEffect, useState } from "react";
import {
  dismissHashReference,
  isHashReferenceDismissed,
  reconcileHashReferenceDismissal,
  type HashReferenceAnchor,
  type HashReferenceDismissal,
} from "../../lib/hash-reference-dismissal";

/**
 * Escape on the `#` popover closes it for that `#` until the caret leaves
 * the reference. A composer's generic dismissal key names the query, which
 * the next keystroke changes, so `#` keeps its own. See
 * `HashReferenceDismissal`.
 *
 * `trigger` is the `#` trigger read from the text at the caret, before cold
 * or dismissal filtering. `resetKey` drops the dismissal when the composer
 * moves to another thread or directory.
 */
export function useHashReferenceDismissal(
  trigger: HashReferenceAnchor | undefined,
  resetKey?: string,
): {
  clear: () => void;
  dismiss: (start: number) => void;
  dismissed: boolean;
} {
  const [dismissal, setDismissal] = useState<HashReferenceDismissal>();
  const start = trigger?.start;
  useEffect(() => {
    setDismissal((current) => reconcileHashReferenceDismissal(
      current,
      start === undefined ? undefined : { start },
    ));
  }, [start]);
  useEffect(() => {
    setDismissal(undefined);
  }, [resetKey]);
  const dismiss = useCallback((anchor: number): void => {
    setDismissal(dismissHashReference({ start: anchor }));
  }, []);
  const clear = useCallback((): void => setDismissal(undefined), []);
  return { clear, dismiss, dismissed: isHashReferenceDismissed(dismissal, trigger) };
}
