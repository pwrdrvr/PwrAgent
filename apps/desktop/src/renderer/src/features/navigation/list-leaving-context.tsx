import { createContext } from "react";
import type { ListDepartureReason } from "./list-departure-motion";

/**
 * Rows the shown list holds that no longer belong to it, and why. A row in
 * this map stays where it is, dimmed, with a chip naming where it went, until
 * the list commits (`list-choreography.ts`).
 */
export const ListLeavingContext = createContext<ReadonlyMap<string, ListDepartureReason>>(new Map());

export const LIST_LEAVING_LABELS: Record<ListDepartureReason, string> = {
  progress: "→ In progress",
  read: "Read",
  moved: "Moved",
};
