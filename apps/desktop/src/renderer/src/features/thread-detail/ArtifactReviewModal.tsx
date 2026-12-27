import { useCallback, useEffect, useId, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  artifactContentRevision,
  formatArtifactApprovalReply,
  formatArtifactReviewReply,
  matchArtifactByQuery,
  type ArtifactReviewComment,
  type ThreadArtifactDocument,
} from "@pwragent/shared/artifact-review";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type {
  DesktopApplicationDiscoveryCandidate,
  DesktopApplicationsSnapshot,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import {
  ArtifactPageIcon,
  ArtifactStackIcon,
  CloseIcon,
  PopoutIcon,
  RefreshIcon,
} from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { useModalDialog } from "../../lib/useModalDialog";
import { ArtifactReviewerBody } from "./ArtifactReviewerBody";
import type { ArtifactReviewDraftStore } from "./artifact-review-drafts";
import { formatArtifactTime } from "./context-panels/ThreadArtifactsSection";
import { useFilePreviewRead } from "./useFilePreviewRead";

export type ArtifactReviewModalProps = {
  open: boolean;
  artifacts: readonly ThreadArtifactDocument[];
  loading: boolean;
  error?: string;
  unavailableReason?: string;
  initialQuery?: string;
  initialArtifactPath?: string;
  /** The listing that may contain the initial artifact has not settled yet. */
  initialSelectionPending?: boolean;
  thread?: { backend: import("@pwragent/shared/contracts/normalized-app-server").AppServerBackendKind; threadId: string };
  federationTarget?: FederationTarget;
  applications?: DesktopApplicationsSnapshot;
  editorApplication?: DesktopApplicationDiscoveryCandidate;
  desktopApi?: DesktopApi;
  directoryPaths?: readonly string[];
  fileViewerContext?: MarkdownFileViewerContext;
  reviewDisabled?: boolean;
  reviewDisabledReason?: string;
  returnFocus?: RefObject<HTMLElement | null>;
  onRefresh: () => void;
  onSendReply?: (text: string) => Promise<boolean>;
  drafts?: ArtifactReviewDraftStore;
  onPopOut?: (artifact: ThreadArtifactDocument) => void;
  onClose: () => void;
};

export function ArtifactReviewModal(props: ArtifactReviewModalProps) {
  const { open, artifacts, initialArtifactPath, initialQuery, onClose } = props;
  const initialSelectionPending = Boolean(props.initialSelectionPending || props.loading);
  const titleId = useId();
  const [selectedPath, setSelectedPath] = useState<string>();
  const [readSequence, setReadSequence] = useState(0);

  const dialogRef = useModalDialog<HTMLDivElement>({
    open,
    onClose,
    returnFocus: props.returnFocus,
  });

  // What the dialog was opened for chooses the artifact once per open. After
  // that a new listing never moves the operator off the one on screen.
  const initialSelectionDoneRef = useRef(false);
  useEffect(() => {
    if (!open) {
      initialSelectionDoneRef.current = false;
      return;
    }
    if (!initialSelectionDoneRef.current) {
      initialSelectionDoneRef.current = !initialSelectionPending;
      const initial = artifacts.find((item) => item.path === initialArtifactPath)
        ?? (initialQuery ? matchArtifactByQuery(artifacts, initialQuery) : undefined);
      if (initial) {
        setSelectedPath(initial.path);
        return;
      }
    }
    setSelectedPath((current) =>
      current && artifacts.some((item) => item.path === current)
        ? current
        : artifacts[0]?.path);
  }, [artifacts, initialArtifactPath, initialQuery, initialSelectionPending, open]);

  const selectArtifact = (path: string) => {
    initialSelectionDoneRef.current = true;
    setSelectedPath(path);
  };

  const selectedArtifact = useMemo(
    () => artifacts.find((item) => item.path === selectedPath) ?? artifacts[0],
    [artifacts, selectedPath],
  );

  const loadState = useFilePreviewRead(
    open ? props.desktopApi?.readMarkdownFile : undefined,
    open ? selectedArtifact?.path : undefined,
    props.thread,
    props.federationTarget,
    undefined,
    selectedArtifact ? `${readSequence}:${artifactContentRevision(selectedArtifact)}` : undefined,
  );

  const handleRefresh = useCallback(() => {
    props.onRefresh();
    setReadSequence((value) => value + 1);
  }, [props]);

  const handleOpenInEditor = useCallback(() => {
    if (!selectedArtifact || !props.editorApplication || !props.desktopApi?.openApplication) {
      return;
    }
    void props.desktopApi.openApplication({
      applicationId: props.editorApplication.id,
      kind: "editor",
      targetPath: selectedArtifact.path,
    });
  }, [props.desktopApi, props.editorApplication, selectedArtifact]);

  const handleApprove = useCallback(
    async (note?: string): Promise<boolean> => {
      if (!selectedArtifact || !props.onSendReply) {
        return false;
      }
      const reply = formatArtifactApprovalReply(selectedArtifact, note);
      return await props.onSendReply(reply);
    },
    [props, selectedArtifact],
  );

  const handleSendFeedback = useCallback(
    async (params: {
      comments: ArtifactReviewComment[];
      generalFeedback: string;
    }): Promise<boolean> => {
      if (!selectedArtifact || !props.onSendReply) {
        return false;
      }
      const reply = formatArtifactReviewReply(selectedArtifact, params);
      if (!reply) {
        return false;
      }
      return await props.onSendReply(reply);
    },
    [props, selectedArtifact],
  );

  if (!open) {
    return null;
  }

  const showSidebar = artifacts.length > 1;

  return createPortal(
    <div
      className="artifact-review-modal__backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="artifact-review-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <header className="artifact-review-modal__topbar">
          <div className="artifact-review-modal__topbar-title">
            <ArtifactStackIcon size={16} aria-hidden="true" />
            <h1 id={titleId} className="artifact-review-modal__heading">
              Artifact Reviewer
            </h1>
            {artifacts.length > 0 ? (
              <span className="artifact-review-modal__count">{artifacts.length}</span>
            ) : null}
          </div>
          <div className="artifact-review-modal__topbar-actions">
            <button
              type="button"
              className="artifact-review__icon-btn tooltip-target"
              aria-label="Refresh artifacts"
              data-tooltip="Refresh artifacts"
              onClick={handleRefresh}
            >
              <RefreshIcon size={15} aria-hidden="true" />
            </button>
            {selectedArtifact && props.onPopOut ? (
              <button
                type="button"
                className="artifact-review__icon-btn tooltip-target"
                aria-label="Pop out to Files window"
                data-tooltip="Pop out to Files window"
                onClick={() => {
                  props.onPopOut?.(selectedArtifact);
                  onClose();
                }}
              >
                <PopoutIcon size={15} aria-hidden="true" />
              </button>
            ) : null}
            <button
              type="button"
              className="artifact-review__icon-btn"
              aria-label="Close artifact reviewer"
              onClick={onClose}
            >
              <CloseIcon size={16} aria-hidden="true" />
            </button>
          </div>
        </header>

        <div
          className={`artifact-review-modal__shell${
            showSidebar ? " artifact-review-modal__shell--split" : ""
          }`}
        >
          {showSidebar ? (
            <aside className="artifact-review-modal__sidebar" aria-label="Thread artifacts">
              <div className="artifact-review-modal__list">
                {artifacts.map((artifact) => {
                  const active = artifact.path === selectedArtifact?.path;
                  const updated = formatArtifactTime(artifact.updatedAtMs);
                  return (
                    <button
                      key={artifact.path}
                      type="button"
                      className={`artifact-review-modal__list-item${
                        active ? " artifact-review-modal__list-item--active" : ""
                      }`}
                      aria-current={active ? "true" : undefined}
                      onClick={() => selectArtifact(artifact.path)}
                    >
                      <span className="artifact-review-modal__item-head">
                        <ArtifactPageIcon size={13} aria-hidden="true" />
                        <span className="artifact-review-modal__item-title">{artifact.title}</span>
                      </span>
                      <span className="artifact-review-modal__item-meta">
                        <span>{artifact.name}</span>
                        {updated ? <span>{updated}</span> : null}
                      </span>
                      {artifact.requestFeedback ? (
                        <span className="artifact-review__badge artifact-review__badge--feedback">
                          Feedback requested
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </aside>
          ) : null}

          <div className="artifact-review-modal__main">
            {props.loading && artifacts.length === 0 ? (
              <div className="artifact-review-modal__empty">
                <p>Loading artifacts…</p>
              </div>
            ) : props.unavailableReason ? (
              <div className="artifact-review-modal__empty">
                <p>{props.unavailableReason}</p>
              </div>
            ) : props.error && artifacts.length === 0 ? (
              <div className="artifact-review-modal__empty" role="alert">
                <p>{props.error}</p>
              </div>
            ) : !selectedArtifact ? (
              <div className="artifact-review-modal__empty">
                <p>No artifacts have been written for this thread yet.</p>
                <p className="artifact-review-modal__empty-hint">
                  Markdown artifacts saved by Antigravity in this thread appear here for review.
                </p>
              </div>
            ) : (
              <ArtifactReviewerBody
                artifact={selectedArtifact}
                loadState={loadState}
                listingError={props.error}
                drafts={props.drafts}
                applications={props.applications}
                desktopApi={props.desktopApi}
                directoryPaths={props.directoryPaths}
                fileViewerContext={props.fileViewerContext}
                editorApplication={props.editorApplication}
                reviewDisabled={props.reviewDisabled}
                reviewDisabledReason={props.reviewDisabledReason}
                onApprove={props.onSendReply ? handleApprove : undefined}
                onSendFeedback={props.onSendReply ? handleSendFeedback : undefined}
                onOpenInEditor={props.editorApplication ? handleOpenInEditor : undefined}
              />
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
