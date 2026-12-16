import { useEffect, useRef, useState } from "react";
import type { NavigationThreadSummary, ThreadInboxState } from "@pwragent/shared/contracts/navigation";
import { markReadCoversThread, subscribeExplicitMarkRead } from "../../lib/explicit-mark-read-signal";
import { advanceUnreadVisit, NO_UNREAD_VISIT, type UnreadVisit } from "./unread-boundary";

/**
 * The seen watermark the open thread had when this visit began, if it was
 * unread then. See `advanceUnreadVisit` for what ends it. `linkedDirectories`
 * lets a project's Mark Read end it too.
 */
export function useUnreadVisitWatermark(
  threadKey: string | undefined,
  inbox: ThreadInboxState | undefined,
  linkedDirectories?: NavigationThreadSummary["linkedDirectories"],
): number | undefined {
  const [visit, setVisit] = useState<UnreadVisit>(NO_UNREAD_VISIT);
  // Advanced during render, the way React derives state from props: the
  // first commit of a newly opened thread already carries its line, so the
  // transcript never paints the thread without it and then shifts.
  const next = advanceUnreadVisit(visit, { threadKey, inbox });
  if (next !== visit) setVisit(next);

  const directoriesRef = useRef(linkedDirectories);
  useEffect(() => {
    directoriesRef.current = linkedDirectories;
  }, [linkedDirectories]);

  useEffect(() => subscribeExplicitMarkRead((marked) => {
    setVisit((current) => {
      if (current.threadKey === undefined
        || !markReadCoversThread(marked, current.threadKey, directoriesRef.current)) {
        return current;
      }
      return advanceUnreadVisit(current, {
        threadKey: current.threadKey,
        inbox: undefined,
        markedRead: new Set([current.threadKey]),
      });
    });
  }), []);

  return next.threadKey === threadKey ? next.watermark : undefined;
}
