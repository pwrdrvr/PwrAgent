import { useLayoutEffect, useRef } from "react";
import type { PendingLaunchpadCreation } from "../../lib/useThreadNavigation";

/**
 * Submitting from the composer bypasses the sidebar's command wrappers.
 * Reveal each creation/handoff before paint, then let the existing read
 * fence freeze its landed position. Background arrivals still append.
 */
export function useRevealPendingCreations(
  creations: readonly PendingLaunchpadCreation[] | undefined,
  threadStarts: readonly PendingLaunchpadCreation[] | undefined,
  reveal: <Revealed>(operation: () => Revealed) => Revealed,
): void {
  const revision = JSON.stringify([...creations ?? [], ...threadStarts ?? []]
    .map((creation) => [creation.operationId, creation.threadKey]));
  const revealedRevisionRef = useRef(revision);
  useLayoutEffect(() => {
    if (revealedRevisionRef.current === revision) return;
    revealedRevisionRef.current = revision;
    reveal(() => undefined);
  }, [revision, reveal]);
}
