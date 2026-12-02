import { createContext, useContext } from "react";

/**
 * Opens the composer's review panel on the selected thread. A review that
 * could not run offers it as Run again, on the pull request it was for.
 */
export type TranscriptRunReviewAgainHandler = (request: { pullRequest?: string }) => void;

export const TranscriptReviewActionContext = createContext<
  TranscriptRunReviewAgainHandler | undefined
>(undefined);

export function useTranscriptRunReviewAgain(): TranscriptRunReviewAgainHandler | undefined {
  return useContext(TranscriptReviewActionContext);
}
