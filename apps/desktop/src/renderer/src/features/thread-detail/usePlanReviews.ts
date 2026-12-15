import { useCallback, useMemo, useState } from "react";
import type {
  AppServerThreadEntry,
  AppServerThreadPlanEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  derivePlanReviewStates,
  type PlanReviewContext,
  type TranscriptPlanReviewHandlers,
} from "./plan-review";
import type { TranscriptPlanReview } from "./TranscriptPlan";

/**
 * The review controls for each proposed plan in a transcript. States come
 * from the entries alone; the one local fact is a reply this window just
 * sent, which bridges the moment before the transcript shows it.
 */
export function usePlanReviews(params: {
  threadScope: string;
  entries: readonly AppServerThreadEntry[];
  threadRunning: boolean;
  hasPendingRequest: boolean;
  handlers?: TranscriptPlanReviewHandlers;
}): (entry: AppServerThreadPlanEntry) => TranscriptPlanReview | undefined {
  const { threadScope, entries, threadRunning, hasPendingRequest, handlers } = params;
  const [sentReply, setSentReply] = useState<
    { threadScope: string } & NonNullable<PlanReviewContext["localReply"]>
  >();
  const localReply = sentReply?.threadScope === threadScope ? sentReply : undefined;
  const states = useMemo(
    () => derivePlanReviewStates(entries, { threadRunning, hasPendingRequest, localReply }),
    [entries, threadRunning, hasPendingRequest, localReply],
  );
  const onApprove = handlers?.onApprove;
  const onRequestChanges = handlers?.onRequestChanges;
  return useCallback((entry: AppServerThreadPlanEntry) => {
    const state = states.get(entry.id);
    if (!state) return undefined;
    if (state !== "pending") return { state };
    return {
      state,
      ...(onApprove ? {
        onApprove: async () => {
          const accepted = await onApprove();
          if (accepted) setSentReply({ threadScope, planId: entry.id, decision: "approved" });
          return accepted;
        },
      } : {}),
      ...(onRequestChanges ? {
        onRequestChanges: async (feedback: string) => {
          const accepted = await onRequestChanges(feedback);
          if (accepted) setSentReply({ threadScope, planId: entry.id, decision: "changes-requested" });
          return accepted;
        },
      } : {}),
    };
  }, [states, onApprove, onRequestChanges, threadScope]);
}
