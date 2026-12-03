import { createContext, useContext } from "react";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";

/**
 * Opens the composer's review panel on the selected thread. A review that
 * could not run offers it as Run again, on the pull request it was for, and
 * the new review replaces it once it starts.
 */
export type TranscriptRunReviewAgainHandler = (review: ThreadReview) => void;

export const TranscriptReviewActionContext = createContext<
  TranscriptRunReviewAgainHandler | undefined
>(undefined);

export function useTranscriptRunReviewAgain(): TranscriptRunReviewAgainHandler | undefined {
  return useContext(TranscriptReviewActionContext);
}
