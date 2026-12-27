import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ThreadArtifactDocument } from "@pwragent/shared/artifact-review";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import type {
  DesktopApplicationsSnapshot,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import { resolvePreferredEditor } from "../../lib/preferred-application";
import { useEventCallback } from "../../lib/useEventCallback";
import { ArtifactReviewModal } from "./ArtifactReviewModal";
import { createArtifactReviewDraftStore } from "./artifact-review-drafts";
import type { ArtifactsContextPanelProps } from "./context-panels/ArtifactsContextPanel";
import { useThreadArtifacts } from "./useThreadArtifacts";

export type ThreadArtifactReviewerController = {
  composerOpenHandler?: (query?: string) => void;
  contextPanelProps?: ArtifactsContextPanelProps & { hasFeedbackRequest?: boolean };
  modal: ReactNode;
};

type ThreadViewArtifactSource = {
  activeFederationTarget?: FederationTarget;
  applications?: DesktopApplicationsSnapshot;
  desktopApi?: DesktopApi;
  composerDisabled?: boolean;
};

/**
 * Coordinates the three artifact-reviewer surfaces (composer `/artifact` modal,
 * right-side context rail tab, and pop-out Files window) for Antigravity threads.
 */
export function useThreadArtifactReviewer(
  viewProps: ThreadViewArtifactSource,
  selectedThread: NavigationThreadSummary | undefined,
  selectedThreadKey: string | undefined,
  threadView: boolean,
  fileViewer: { directoryPaths: readonly string[]; fileViewerContext?: MarkdownFileViewerContext },
  threadLocked: boolean,
  onAnswerThread: (text: string, busyBehavior?: "queue") => Promise<boolean>,
): ThreadArtifactReviewerController {
  const { directoryPaths, fileViewerContext } = fileViewer;
  const {
    activeFederationTarget,
    applications,
    desktopApi,
    composerDisabled,
  } = viewProps;
  const preferredEditor = useMemo(
    () => resolvePreferredEditor(applications),
    [applications],
  );

  const supported = selectedThread?.source === "acp:antigravity";
  const reviewable = useThreadArtifacts({
    thread: selectedThread,
    desktopApi,
    enabled: supported,
  });

  const [modalState, setModalState] = useState<{
    open: boolean;
    query?: string;
    path?: string;
    /** The refresh this open asked for, which may be what lists its artifact. */
    refresh?: number;
  }>({ open: false });
  const [drafts] = useState(createArtifactReviewDraftStore);

  useEffect(() => {
    setModalState({ open: false });
  }, [selectedThreadKey]);

  const openModal = useEventCallback((options?: { query?: string; path?: string }) => {
    const refresh = reviewable.refresh();
    setModalState({
      open: true,
      query: options?.query,
      path: options?.path,
      refresh,
    });
  });

  const closeModal = useEventCallback(() => {
    setModalState({ open: false });
  });

  const openFromComposer = useEventCallback((query?: string) => {
    openModal({ query });
  });

  const popOut = useEventCallback((artifact: ThreadArtifactDocument) => {
    if (!fileViewerContext || !desktopApi?.openMarkdownFileViewer) {
      return;
    }
    const artifactFiles = reviewable.artifacts.map((item) => ({
      path: item.path,
      label: item.name,
      artifact: item,
    }));
    void desktopApi
      .openMarkdownFileViewer({
        context: fileViewerContext,
        file: { path: artifact.path, label: artifact.name, artifact },
        files: artifactFiles,
        artifactReview: true,
        editorApplication: preferredEditor,
      })
      .catch((error: unknown) => {
        console.error("Failed to open artifact in Files window", error);
      });
  });

  const sendReviewReply = useEventCallback(async (text: string): Promise<boolean> => {
    if (composerDisabled || threadLocked) {
      return false;
    }
    return await onAnswerThread(text, "queue");
  });

  if (!supported || !selectedThread) {
    return { modal: null };
  }

  const federationTarget = selectedThread.federation?.ref.target ?? activeFederationTarget;
  const reviewDisabled = Boolean(composerDisabled || threadLocked);
  const reviewDisabledReason = threadLocked
    ? "Unlock this thread to send artifact review replies."
    : composerDisabled
      ? "Replies are currently disabled for this thread."
      : undefined;
  const canPopOut = Boolean(fileViewerContext && desktopApi?.openMarkdownFileViewer);
  // `sendReviewReply` refuses while replies are disabled. The surfaces keep the
  // handler either way, so a brief disconnect only disables their controls.
  const threadRef = { backend: selectedThread.source, threadId: selectedThread.id };

  return {
    composerOpenHandler: openFromComposer,
    contextPanelProps: {
      artifacts: reviewable.artifacts,
      loading: reviewable.loading,
      error: reviewable.error,
      unavailableReason: reviewable.unavailableReason,
      hasFeedbackRequest: reviewable.hasFeedbackRequest,
      thread: threadRef,
      federationTarget,
      applications,
      editorApplication: preferredEditor,
      desktopApi,
      directoryPaths,
      fileViewerContext,
      reviewDisabled,
      reviewDisabledReason,
      onRefresh: reviewable.refresh,
      onSendReply: sendReviewReply,
      drafts,
      onOpenModal: (artifact) => openModal({ path: artifact?.path }),
      onPopOut: canPopOut ? popOut : undefined,
    },
    modal: threadView ? (
      <ArtifactReviewModal
        open={modalState.open}
        artifacts={reviewable.artifacts}
        loading={reviewable.loading}
        error={reviewable.error}
        unavailableReason={reviewable.unavailableReason}
        initialQuery={modalState.query}
        initialArtifactPath={modalState.path}
        initialSelectionPending={reviewable.settledRefresh < (modalState.refresh ?? 0)}
        thread={threadRef}
        federationTarget={federationTarget}
        applications={applications}
        editorApplication={preferredEditor}
        desktopApi={desktopApi}
        directoryPaths={directoryPaths}
        fileViewerContext={fileViewerContext}
        reviewDisabled={reviewDisabled}
        reviewDisabledReason={reviewDisabledReason}
        onRefresh={reviewable.refresh}
        onSendReply={sendReviewReply}
        drafts={drafts}
        onPopOut={canPopOut ? popOut : undefined}
        onClose={closeModal}
      />
    ) : null,
  };
}
