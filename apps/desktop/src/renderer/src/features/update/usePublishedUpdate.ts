import { useEffect, useRef } from "react";
import type { UpdateItem, UpdateItemKey, UpdatesStore } from "./updates-store";

/** How long a success stays before its row leaves. */
export const UPDATE_SUCCESS_VISIBLE_MS = 8_000;

/**
 * Hands a producer's current item to the Updates store and times out its
 * success. Memoize `item`: a new object is a new publication.
 *
 * The timer dismisses at the source. If the pointer is on the rows then, the
 * store keeps this row in place until it leaves.
 */
export function usePublishedUpdate(
  store: UpdatesStore,
  key: UpdateItemKey,
  item: UpdateItem | undefined,
): void {
  useEffect(() => {
    store.set(key, item);
  }, [store, key, item]);
  useEffect(() => () => store.set(key, undefined), [store, key]);
  // Keyed by what it says, so a rebuilt item does not restart the countdown.
  const expiring = item?.state === "succeeded" ? item.announcement ?? item.title : undefined;
  const dismissRef = useRef(item?.dismiss);
  dismissRef.current = item?.dismiss;
  useEffect(() => {
    if (expiring === undefined) return undefined;
    const timer = setTimeout(() => dismissRef.current?.(), UPDATE_SUCCESS_VISIBLE_MS);
    return () => clearTimeout(timer);
  }, [expiring]);
}
