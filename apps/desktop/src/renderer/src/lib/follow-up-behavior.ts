/**
 * `general.follow_up_behavior` as this window currently sees it: what a
 * message sent while a turn runs does, and so what Enter, the send button and
 * their tooltips say in every composer.
 *
 * `useDesktopSettings` owns the settings snapshot and publishes the value
 * here, so a composer deep in the thread view or on a Star Map card follows
 * it without each layer between passing it down.
 */
import { useSyncExternalStore } from "react";
import type { DesktopFollowUpBehavior } from "@pwragent/shared/contracts/settings";

const listeners = new Set<() => void>();
/**
 * Queue until the first settings read lands, whatever the default is: a
 * message queued by mistake can still be steered from its card, but one
 * steered by mistake cannot be taken back.
 */
let behavior: DesktopFollowUpBehavior = "queue";

export function publishFollowUpBehavior(next: DesktopFollowUpBehavior): void {
  if (next === behavior) return;
  behavior = next;
  for (const listener of listeners) {
    listener();
  }
}

export function followUpBehavior(): DesktopFollowUpBehavior {
  return behavior;
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** {@link followUpBehavior}, following changes saved from any window. */
export function useFollowUpBehavior(): DesktopFollowUpBehavior {
  return useSyncExternalStore(subscribe, followUpBehavior, followUpBehavior);
}
