import { useCallback, useEffect, useMemo, useState } from "react";
import {
  artifactContentRevision,
  formatArtifactApprovalReply,
  formatArtifactReviewReply,
  type ArtifactReviewComment,
  type ThreadArtifactDocument,
} from "@pwragent/shared/artifact-review";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopApplicationDiscoveryCandidate,
  DesktopApplicationsSnapshot,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import {
  ArtifactPageIcon,
  ExpandIcon,
  PopoutIcon,
  RefreshIcon,
} from "../../../icons";
import type { DesktopApi } from "../../../lib/desktop-api";
import { ArtifactReviewerBody } from "../ArtifactReviewerBody";
import type { ArtifactReviewDraftStore } from "../artifact-review-drafts";
import { useFilePreviewRead } from "../useFilePreviewRead";
import { formatArtifactTime } from "./ThreadArtifactsSection";

export type ArtifactsContextPanelProps = {
  artifacts: readonly ThreadArtifactDocument[];
  loading: boolean;
  error?: string;
  unavailableReason?: string;
  thread?: { backend: AppServerBackendKind; threadId: string };
  federationTarget?: FederationTarget;
  applications?: DesktopApplicationsSnapshot;
  editorApplication?: DesktopApplicationDiscoveryCandidate;
  desktopApi?: DesktopApi;
  directoryPaths?: readonly string[];
  fileViewerContext?: MarkdownFileViewerContext;
  reviewDisabled?: boolean;
  reviewDisabledReason?: string;
  onRefresh: () => void;
  onSendReply?: (text: string) => Promise<boolean>;
  drafts?: ArtifactReviewDraftStore;
  onOpenModal?: (artifact?: ThreadArtifactDocument) => void;
  onPopOut?: (artifact: ThreadArtifactDocument) => void;
};

export function ArtifactsContextPanel(props: ArtifactsContextPanelProps) {
  const { artifacts } = props;
  const [selectedPath, setSelectedPath] = useState<string>();
  const [readSequence, setReadSequence] = useState(0);

  useEffect(() => {
    setSelectedPath((current) =>
      current && artifacts.some((item) => item.path === current)
        ? current
        : artifacts[0]?.path);
  }, [artifacts]);

  const selectedArtifact = useMemo(
    () => artifacts.find((item) => item.path === selectedPath) ?? artifacts[0],
    [artifacts, selectedPath],
  );

  const loadState = useFilePreviewRead(
    props.desktopApi?.readMarkdownFile,
    selectedArtifact?.path,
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
      return await props.onSendReply(formatArtifactApprovalReply(selectedArtifact, note));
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
      return reply ? await props.onSendReply(reply) : false;
    },
    [props, selectedArtifact],
  );

  return (
    <section className="artifacts-panel" aria-label="Artifacts">
      <header className="artifacts-panel__header">
        <div className="artifacts-panel__heading-group">
          <h3 className="artifacts-panel__heading">Artifacts</h3>
          {artifacts.length > 0 ? (
            <span className="artifacts-panel__count">{artifacts.length}</span>
          ) : null}
        </div>
        <div className="artifacts-panel__actions">
          <button
            type="button"
            className="artifact-review__icon-btn tooltip-target"
            aria-label="Refresh artifacts"
            data-tooltip="Refresh artifacts"
            onClick={handleRefresh}
          >
            <RefreshIcon size={14} aria-hidden="true" />
          </button>
          {selectedArtifact && props.onOpenModal ? (
            <button
              type="button"
              className="artifact-review__icon-btn tooltip-target"
              aria-label="Open artifact reviewer dialog"
              data-tooltip="Expand reviewer"
              onClick={() => props.onOpenModal?.(selectedArtifact)}
            >
              <ExpandIcon size={14} aria-hidden="true" />
            </button>
          ) : null}
          {selectedArtifact && props.onPopOut ? (
            <button
              type="button"
              className="artifact-review__icon-btn tooltip-target"
              aria-label="Pop out to Files window"
              data-tooltip="Pop out to Files window"
              onClick={() => props.onPopOut?.(selectedArtifact)}
            >
              <PopoutIcon size={14} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </header>

      {props.loading && artifacts.length === 0 ? (
        <p className="artifacts-panel__empty">Loading artifacts…</p>
      ) : props.unavailableReason ? (
        <p className="artifacts-panel__empty">{props.unavailableReason}</p>
      ) : props.error && artifacts.length === 0 ? (
        <p className="artifacts-panel__empty artifacts-panel__empty--error" role="alert">
          {props.error}
        </p>
      ) : artifacts.length === 0 ? (
        <div className="artifacts-panel__empty">
          <p>No artifacts yet for this thread.</p>
          <p className="artifacts-panel__empty-hint">
            Plans, reports, and walkthroughs Antigravity writes in this thread appear here for
            review. Once one exists, <code>/artifact</code> opens it in a larger reviewer.
          </p>
        </div>
      ) : (
        <>
          {artifacts.length > 1 ? (
            <div className="artifacts-panel__selector" role="group" aria-label="Thread artifacts">
              {artifacts.map((artifact) => {
                const active = artifact.path === selectedArtifact?.path;
                const updated = formatArtifactTime(artifact.updatedAtMs);
                return (
                  <button
                    key={artifact.path}
                    type="button"
                    className={`artifacts-panel__item${
                      active ? " artifacts-panel__item--active" : ""
                    }`}
                    aria-current={active ? "true" : undefined}
                    onClick={() => setSelectedPath(artifact.path)}
                  >
                    <ArtifactPageIcon size={13} aria-hidden="true" />
                    <span className="artifacts-panel__item-text">
                      <span className="artifacts-panel__item-title">{artifact.title}</span>
                      <span className="artifacts-panel__item-meta">
                        {artifact.name}
                        {updated ? ` · ${updated}` : ""}
                      </span>
                    </span>
                    {artifact.requestFeedback ? (
                      <span className="artifact-review__badge artifact-review__badge--feedback">
                        Review
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ) : null}

          {selectedArtifact ? (
            <div className="artifacts-panel__viewer">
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
                compact
                reviewDisabled={props.reviewDisabled}
                reviewDisabledReason={props.reviewDisabledReason}
                onApprove={props.onSendReply ? handleApprove : undefined}
                onSendFeedback={props.onSendReply ? handleSendFeedback : undefined}
                onOpenInEditor={props.editorApplication ? handleOpenInEditor : undefined}
              />
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
