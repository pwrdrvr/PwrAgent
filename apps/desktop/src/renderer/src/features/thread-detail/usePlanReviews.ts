import { useCallback, useMemo, useState } from "react";
import type { AppServerCollaborationModeRequest } from "@pwragent/shared/contracts/agent";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  AppServerThreadEntry,
  AppServerThreadPlanEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../lib/desktop-api";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { useEventCallback } from "../../lib/useEventCallback";
import { PLAN_COLLABORATION_MODE } from "../composer/composer-plan-mode";
import {
  createPlanReviewFolder,
  PLAN_APPROVAL_TEXT,
  planReviewStatesFromFold,
  planRevisionText,
  type PlanReviewContext,
  type TranscriptPlanReviewHandlers,
} from "./plan-review";
import type { TranscriptPlanReview } from "./TranscriptPlan";

/**
 * The review controls for each proposed plan in a transcript. States come
 * from the entries alone; the one local fact is a reply this window just
 * sent, which bridges the moment before the transcript shows it. A streamed
 * delta refolds only the entries it changed.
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
  // One folder per thread: a different thread never resumes another's fold.
  const folder = useMemo(() => {
    void threadScope;
    return createPlanReviewFolder();
  }, [threadScope]);
  const fold = useMemo(() => folder(entries), [folder, entries]);
  const states = useMemo(
    () => planReviewStatesFromFold(fold, { threadRunning, hasPendingRequest, localReply }),
    [fold, threadRunning, hasPendingRequest, localReply],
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

/**
 * The thread view's plan handlers. A proposed plan is answered by a reply
 * through the composer's own send path: Approve implements it, Request
 * changes plans again in Plan mode. Save is offered only for a thread on
 * this machine.
 */
export function usePlanReviewHandlers(params: {
  thread?: NavigationThreadSummary;
  composerDisabled?: boolean;
  savePlanToWorkspace?: DesktopApi["savePlanToWorkspace"];
  answer: (
    text: string,
    busyBehavior?: "queue",
    reviewFix?: boolean,
    collaborationMode?: AppServerCollaborationModeRequest,
  ) => Promise<boolean>;
}): TranscriptPlanReviewHandlers {
  const { thread, composerDisabled, savePlanToWorkspace, answer } = params;
  const approve = useEventCallback(() => answer(PLAN_APPROVAL_TEXT));
  const requestChanges = useEventCallback((feedback: string) =>
    answer(planRevisionText(feedback), undefined, undefined, PLAN_COLLABORATION_MODE));
  const local = thread
    && (thread.federation?.ref.target ?? readRendererFederationTarget())?.scope !== "remote";
  const saveTarget = local && !composerDisabled && savePlanToWorkspace
    ? { backend: thread.source, threadId: thread.id }
    : undefined;
  const canSave = saveTarget !== undefined;
  const save = useEventCallback(async (markdown: string) => {
    if (!saveTarget || !savePlanToWorkspace) {
      return { ok: false as const, error: "Save the plan on the machine that runs this thread." };
    }
    return await savePlanToWorkspace({ ...saveTarget, markdown });
  });
  return useMemo<TranscriptPlanReviewHandlers>(() => ({
    ...(composerDisabled ? {} : { onApprove: approve, onRequestChanges: requestChanges }),
    ...(canSave ? { onSave: save } : {}),
  }), [composerDisabled, approve, requestChanges, canSave, save]);
}
