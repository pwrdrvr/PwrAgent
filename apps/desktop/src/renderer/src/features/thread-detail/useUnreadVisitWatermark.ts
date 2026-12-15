import { useEffect, useState } from "react";
import type { ThreadInboxState } from "@pwragent/shared/contracts/navigation";
import { subscribeExplicitMarkRead } from "../../lib/explicit-mark-read-signal";
import { advanceUnreadVisit, NO_UNREAD_VISIT, type UnreadVisit } from "./unread-boundary";

/**
 * The seen watermark the open thread had when this visit began, if it was
 * unread then. See `advanceUnreadVisit` for what ends it.
 */
export function useUnreadVisitWatermark(
  threadKey: string | undefined,
  inbox: ThreadInboxState | undefined,
): number | undefined {
  const [visit, setVisit] = useState<UnreadVisit>(NO_UNREAD_VISIT);
  // Advanced during render, the way React derives state from props: the
  // first commit of a newly opened thread already carries its line, so the
  // transcript never paints the thread without it and then shifts.
  const next = advanceUnreadVisit(visit, { threadKey, inbox });
  if (next !== visit) setVisit(next);

  useEffect(() => subscribeExplicitMarkRead((markedRead) => {
    setVisit(current => advanceUnreadVisit(current, {
      threadKey: current.threadKey,
      inbox: undefined,
      markedRead,
    }));
  }), []);

  return next.threadKey === threadKey ? next.watermark : undefined;
}
