import { useMemo, useRef, useState, type Dispatch, type SetStateAction, type RefObject } from "react";
import type { NavigationResumeState } from "@pwragent/shared/navigation-resume-state";
import { navigationThreadSelectionKey } from "./navigation-query-state";

/** Window-owned disclosure survives lens unmounts and determines explicit directory demand. */
export type NavigationDirectoryDisclosure = {
  previousSelectedItemKeyRef: RefObject<string | undefined>;
  handledRevealRequestRef: RefObject<number>;
  expandedByKey: Record<string, boolean>;
  unpinnedExpandedByKey: Record<string, boolean>;
  /** The Settled section's window-local fold, ahead of the owner's saved one. */
  settledExpandedByKey?: Record<string, boolean>;
  /** The Snoozed section's window-local fold, ahead of the viewer's saved one. */
  snoozedExpandedByKey?: Record<string, boolean>;
  setExpandedByKey: Dispatch<SetStateAction<Record<string, boolean>>>;
  setUnpinnedExpandedByKey: Dispatch<SetStateAction<Record<string, boolean>>>;
  setSettledExpandedByKey?: Dispatch<SetStateAction<Record<string, boolean>>>;
  setSnoozedExpandedByKey?: Dispatch<SetStateAction<Record<string, boolean>>>;
};

export function useNavigationDirectoryDisclosure(resume?: NavigationResumeState): NavigationDirectoryDisclosure {
  const previousSelectedItemKeyRef = useRef<string | undefined>(resume?.selection ? navigationThreadSelectionKey(resume.selection) : undefined);
  const handledRevealRequestRef = useRef(0);
  const [expandedByKey, setExpandedByKey] = useState<Record<string, boolean>>(() => resume?.expandedByKey ?? {});
  const [unpinnedExpandedByKey, setUnpinnedExpandedByKey] = useState<Record<string, boolean>>(() => resume?.unpinnedExpandedByKey ?? {});
  const [settledExpandedByKey, setSettledExpandedByKey] = useState<Record<string, boolean>>({});
  const [snoozedExpandedByKey, setSnoozedExpandedByKey] = useState<Record<string, boolean>>({});
  return useMemo(() => ({
    expandedByKey, unpinnedExpandedByKey, settledExpandedByKey, snoozedExpandedByKey,
    setExpandedByKey, setUnpinnedExpandedByKey, setSettledExpandedByKey, setSnoozedExpandedByKey,
    previousSelectedItemKeyRef, handledRevealRequestRef,
  }), [expandedByKey, unpinnedExpandedByKey, settledExpandedByKey, snoozedExpandedByKey]);
}
