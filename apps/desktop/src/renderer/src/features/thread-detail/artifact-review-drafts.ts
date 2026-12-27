import type { ArtifactReviewComment } from "@pwragent/shared/artifact-review";

export type ArtifactReviewDraft = {
  comments: ArtifactReviewComment[];
  generalFeedback: string;
  /** This draft is on its way, so no surface may edit it or send it again. */
  sending?: "approve" | "feedback";
};

export const EMPTY_ARTIFACT_REVIEW_DRAFT: ArtifactReviewDraft = { comments: [], generalFeedback: "" };

/**
 * Unsent review drafts by artifact path. The reviewer dialog and the context
 * rail share one, so a draft survives closing the dialog or changing tabs.
 * It is a store rather than state because its owner is ThreadView, which must
 * not render on every keystroke.
 */
export type ArtifactReviewDraftStore = {
  read: (path: string) => ArtifactReviewDraft;
  update: (path: string, updater: (current: ArtifactReviewDraft) => ArtifactReviewDraft) => void;
  subscribe: (listener: () => void) => () => void;
};

export function createArtifactReviewDraftStore(): ArtifactReviewDraftStore {
  const drafts = new Map<string, ArtifactReviewDraft>();
  const listeners = new Set<() => void>();
  const read = (path: string) => drafts.get(path) ?? EMPTY_ARTIFACT_REVIEW_DRAFT;
  return {
    read,
    update: (path, updater) => {
      const next = updater(read(path));
      if (next.comments.length === 0 && next.generalFeedback === "" && !next.sending) {
        drafts.delete(path);
      } else {
        drafts.set(path, next);
      }
      for (const listener of listeners) {
        listener();
      }
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
