import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import {
  parseArtifactReviewSections,
  resolveArtifactReviewSection,
  type ArtifactReviewAnchor,
  type ArtifactReviewComment,
  type ArtifactReviewSection,
  type ThreadArtifactDocument,
} from "@pwragent/shared/artifact-review";
import type {
  DesktopApplicationDiscoveryCandidate,
  DesktopApplicationsSnapshot,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import { AppIcon } from "../../components/AppIcon";
import {
  CheckIcon,
  ExpandIcon,
  PencilIcon,
  PlusIcon,
  PopoutIcon,
  TrashIcon,
} from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { FilePreviewCopyButton } from "./FilePreview";
import { splitFilePath } from "./FileViewerHeader";
import { SaveMarkdownCopy } from "./SaveMarkdownCopy";
import { ThreadMarkdown } from "./ThreadMarkdown";
import {
  createArtifactReviewDraftStore,
  EMPTY_ARTIFACT_REVIEW_DRAFT,
  type ArtifactReviewDraft,
  type ArtifactReviewDraftStore,
} from "./artifact-review-drafts";
import { formatArtifactTime } from "./context-panels/ThreadArtifactsSection";
import type { FilePreviewLoadState } from "./useFilePreviewRead";

type ArtifactReviewerBodyProps = {
  artifact: ThreadArtifactDocument;
  loadState: FilePreviewLoadState;
  /** The newest listing failed, so this artifact's details may be out of date. */
  listingError?: string;
  /** Drafts shared with the other reviewer surfaces. Defaults to its own. */
  drafts?: ArtifactReviewDraftStore;
  applications?: DesktopApplicationsSnapshot;
  desktopApi?: Pick<
    DesktopApi,
    | "copyRichText"
    | "copyText"
    | "openApplication"
    | "openMarkdownFileViewer"
    | "readMarkdownFile"
    | "revealSavedMarkdownCopy"
    | "saveMarkdownCopy"
    | "platform"
  >;
  directoryPaths?: readonly string[];
  fileViewerContext?: MarkdownFileViewerContext;
  editorApplication?: DesktopApplicationDiscoveryCandidate;
  /** Narrower layout when rendered inside the right-side context rail. */
  compact?: boolean;
  /** Disable reply submission (e.g. locked thread or remote read-only). */
  reviewDisabled?: boolean;
  reviewDisabledReason?: string;
  onApprove?: (note?: string) => Promise<boolean>;
  onSendFeedback?: (params: {
    comments: ArtifactReviewComment[];
    generalFeedback: string;
  }) => Promise<boolean>;
  onPopOut?: () => void;
  onExpand?: () => void;
  onOpenInEditor?: () => void;
};

function sectionAnchor(section: ArtifactReviewSection): ArtifactReviewAnchor {
  return {
    sectionIndex: section.index,
    ...(section.heading ? { sectionHeading: section.heading } : {}),
    sectionExcerpt: section.excerpt,
  };
}

function sectionDisplayLabel(section: ArtifactReviewSection): string {
  return section.heading?.trim() || `Section ${section.index + 1}`;
}

export function ArtifactReviewerBody(props: ArtifactReviewerBodyProps) {
  const { artifact, loadState, compact } = props;
  const [ownDrafts] = useState(createArtifactReviewDraftStore);
  const drafts = props.drafts ?? ownDrafts;
  const [editingAnchor, setEditingAnchor] = useState<ArtifactReviewAnchor>();
  const [editingCommentId, setEditingCommentId] = useState<string>();
  const [inlineCommentText, setInlineCommentText] = useState("");
  const [status, setStatus] = useState<{ text: string; tone: "ok" | "error" }>();
  const inlineInputRef = useRef<HTMLTextAreaElement>(null);
  const inlineEditorRef = useRef<HTMLDivElement>(null);
  // The Comment or Edit button that opened the inline editor. Escape returns
  // focus here through the dismissable layer; Save and Cancel do it by hand,
  // so closing the editor never drops focus to the document body.
  const commentOpenerRef = useRef<HTMLElement | null>(null);
  // A send can settle after the operator moved to another artifact. Its result
  // belongs to the one it was sent for.
  const shownPathRef = useRef(artifact.path);
  const feedbackFieldId = useId();
  const inlineFieldId = useId();

  const readDraft = () => drafts.read(artifact.path);
  const { comments, generalFeedback, sending } = useSyncExternalStore(drafts.subscribe, readDraft);
  const busy = sending !== undefined;

  useEffect(() => {
    shownPathRef.current = artifact.path;
    // Switching artifacts closes any open inline editor and clears transient status,
    // while keeping saved inline comments and general feedback per artifact path.
    setEditingAnchor(undefined);
    setEditingCommentId(undefined);
    setInlineCommentText("");
    setStatus(undefined);
  }, [artifact.path]);

  const loadedContent = loadState.status === "loaded" ? loadState.content : undefined;
  const sections = useMemo(
    () => (loadedContent === undefined ? [] : parseArtifactReviewSections(loadedContent)),
    [loadedContent],
  );
  const editingSectionIndex = useMemo(
    () => editingAnchor && resolveArtifactReviewSection(sections, editingAnchor),
    [editingAnchor, sections],
  );

  useEffect(() => {
    if (editingSectionIndex !== undefined) {
      inlineInputRef.current?.focus();
    }
  }, [editingSectionIndex, editingCommentId]);

  const commentsBySection = useMemo(() => {
    const grouped = new Map<number, ArtifactReviewComment[]>();
    for (const item of comments) {
      const sectionIndex = resolveArtifactReviewSection(sections, item);
      if (sectionIndex === undefined) {
        continue;
      }
      const existing = grouped.get(sectionIndex);
      if (existing) {
        existing.push(item);
      } else {
        grouped.set(sectionIndex, [item]);
      }
    }
    return grouped;
  }, [comments, sections]);

  const updateCurrentDraft = useCallback(
    (updater: (current: ArtifactReviewDraft) => ArtifactReviewDraft) => {
      drafts.update(artifact.path, updater);
    },
    [artifact.path, drafts],
  );

  const openNewComment = (section: ArtifactReviewSection, event: MouseEvent<HTMLElement>) => {
    commentOpenerRef.current = event.currentTarget;
    setEditingAnchor(sectionAnchor(section));
    setEditingCommentId(undefined);
    setInlineCommentText("");
    setStatus(undefined);
  };

  const openEditComment = (comment: ArtifactReviewComment, event: MouseEvent<HTMLElement>) => {
    commentOpenerRef.current = event.currentTarget;
    setEditingAnchor(comment);
    setEditingCommentId(comment.id);
    setInlineCommentText(comment.comment);
    setStatus(undefined);
  };

  const cancelInlineComment = useCallback(() => {
    setEditingAnchor(undefined);
    setEditingCommentId(undefined);
    setInlineCommentText("");
  }, []);

  const closeInlineCommentAndRefocus = () => {
    cancelInlineComment();
    const opener = commentOpenerRef.current;
    if (opener?.isConnected) {
      opener.focus({ preventScroll: true });
    }
  };

  useDismissableLayer({
    open: editingSectionIndex !== undefined,
    onDismiss: cancelInlineComment,
    surfaceRef: inlineEditorRef,
    triggerRef: commentOpenerRef,
  });

  const saveInlineComment = (section: ArtifactReviewSection) => {
    const trimmed = inlineCommentText.trim();
    if (!trimmed) {
      return;
    }
    updateCurrentDraft((draft) => {
      if (editingCommentId) {
        return {
          ...draft,
          comments: draft.comments.map((entry) =>
            entry.id === editingCommentId ? { ...entry, comment: trimmed } : entry),
        };
      }
      const nextComment: ArtifactReviewComment = {
        id: `${section.index}:${Date.now()}:${draft.comments.length}`,
        ...sectionAnchor(section),
        comment: trimmed,
      };
      return {
        ...draft,
        comments: [...draft.comments, nextComment],
      };
    });
    closeInlineCommentAndRefocus();
  };

  const removeComment = (commentId: string) => {
    updateCurrentDraft((draft) => ({
      ...draft,
      comments: draft.comments.filter((entry) => entry.id !== commentId),
    }));
    if (editingCommentId === commentId) {
      cancelInlineComment();
    }
  };

  const clearAllComments = () => {
    updateCurrentDraft((draft) => ({ ...draft, comments: [] }));
    cancelInlineComment();
  };

  const handleInlineKeyDown = (
    event: KeyboardEvent<HTMLTextAreaElement>,
    section: ArtifactReviewSection,
  ) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      saveInlineComment(section);
    }
  };

  const submit = async (
    kind: "approve" | "feedback",
    send: () => Promise<boolean>,
    text: { sent: string; refused: string; failed: string },
  ) => {
    updateCurrentDraft((draft) => ({ ...draft, sending: kind }));
    setStatus(undefined);
    let outcome: { text: string; tone: "ok" | "error" };
    try {
      outcome = await send()
        ? { text: text.sent, tone: "ok" }
        : { text: text.refused, tone: "error" };
    } catch (error) {
      outcome = { text: error instanceof Error ? error.message : text.failed, tone: "error" };
    }
    updateCurrentDraft((draft) => outcome.tone === "ok"
      ? EMPTY_ARTIFACT_REVIEW_DRAFT
      : { ...draft, sending: undefined });
    if (shownPathRef.current !== artifact.path) {
      return;
    }
    if (outcome.tone === "ok") {
      cancelInlineComment();
    }
    setStatus(outcome);
  };

  const handleApprove = async () => {
    const { onApprove } = props;
    if (!onApprove || props.reviewDisabled || busy || comments.length > 0) {
      return;
    }
    await submit("approve", () => onApprove(generalFeedback.trim() || undefined), {
      sent: "Approval sent to thread.",
      refused: "The approval was not sent. Try again when the thread is ready.",
      failed: "Could not send approval.",
    });
  };

  const handleSendFeedback = async () => {
    const { onSendFeedback } = props;
    if (!onSendFeedback || props.reviewDisabled || busy) {
      return;
    }
    if (comments.length === 0 && !generalFeedback.trim()) {
      return;
    }
    await submit("feedback", () => onSendFeedback({
      comments,
      generalFeedback: generalFeedback.trim(),
    }), {
      sent: "Review feedback sent to thread.",
      refused: "Review feedback was not sent. Try again when the thread is ready.",
      failed: "Could not send review feedback.",
    });
  };

  // A Files-window entry with no artifact metadata carries 0: show no time
  // rather than the epoch.
  const updatedLabel = artifact.updatedAtMs > 0
    ? formatArtifactTime(artifact.updatedAtMs)
    : undefined;
  const saveShortcutLabel = props.desktopApi?.platform === "darwin" ? "⌘↩" : "Ctrl+Enter";
  const relativeLinkBase = useMemo(
    () => splitFilePath(artifact.path).folder || undefined,
    [artifact.path],
  );
  const hasReviewContent = comments.length > 0 || generalFeedback.trim().length > 0;
  const canReview = Boolean((props.onApprove || props.onSendFeedback) && !props.reviewDisabled);
  const staleReason = (loadState.status === "loaded" ? loadState.refreshError : undefined)
    ?? props.listingError;
  // An approval carries no inline comments, so Approve waits until they are
  // sent or cleared instead of silently discarding them.
  const approveBlockedByComments = comments.length > 0;

  return (
    <div className={`artifact-review${compact ? " artifact-review--compact" : ""}`}>
      <header className="artifact-review__header">
        <div className="artifact-review__heading-group">
          <div className="artifact-review__title-row">
            <h2 className="artifact-review__title">{artifact.title}</h2>
            {artifact.requestFeedback ? (
              <span className="artifact-review__badge artifact-review__badge--feedback">
                Feedback requested
              </span>
            ) : null}
          </div>
          <div className="artifact-review__meta">
            <span className="artifact-review__filename">{artifact.name}</span>
            {updatedLabel ? (
              <>
                <span aria-hidden="true">·</span>
                <span>Updated {updatedLabel}</span>
              </>
            ) : null}
          </div>
        </div>
        <div className="artifact-review__header-actions">
          {loadState.status === "loaded" ? (
            <FilePreviewCopyButton
              content={loadState.content}
              desktopApi={props.desktopApi}
              kind="markdown"
            />
          ) : null}
          {loadState.status === "loaded" && props.desktopApi?.saveMarkdownCopy ? (
            <SaveMarkdownCopy
              key={artifact.path}
              surface="window"
              path={artifact.path}
              content={loadState.content}
              save={props.desktopApi.saveMarkdownCopy}
              reveal={props.desktopApi.revealSavedMarkdownCopy}
              platform={props.desktopApi.platform}
            />
          ) : null}
          {props.editorApplication && props.onOpenInEditor ? (
            <button
              type="button"
              className="artifact-review__icon-btn tooltip-target"
              aria-label={`Open ${artifact.name} in ${props.editorApplication.name}`}
              data-tooltip={`Open in ${props.editorApplication.name}`}
              onClick={props.onOpenInEditor}
            >
              <AppIcon application={props.editorApplication} size={15} />
            </button>
          ) : null}
          {props.onExpand ? (
            <button
              type="button"
              className="artifact-review__icon-btn tooltip-target"
              aria-label="Open artifact reviewer dialog"
              data-tooltip="Expand reviewer"
              onClick={props.onExpand}
            >
              <ExpandIcon size={15} aria-hidden="true" />
            </button>
          ) : null}
          {props.onPopOut ? (
            <button
              type="button"
              className="artifact-review__icon-btn tooltip-target"
              aria-label="Pop out artifact in Files window"
              data-tooltip="Pop out to Files window"
              onClick={props.onPopOut}
            >
              <PopoutIcon size={15} aria-hidden="true" />
            </button>
          ) : null}
        </div>
      </header>

      {artifact.summary ? (
        <p className="artifact-review__summary">{artifact.summary}</p>
      ) : null}

      {staleReason ? (
        <p className="artifact-review__notice" role="alert">
          This may be out of date. {staleReason}
        </p>
      ) : null}

      {/* Keyed by file, so another artifact starts at its own top. */}
      <div key={artifact.path} className="artifact-review__body">
        {loadState.status === "loading" ? (
          <p className="artifact-review__status-line">Loading artifact…</p>
        ) : null}
        {loadState.status === "error" ? (
          <p className="artifact-review__status-line artifact-review__status-line--error" role="alert">
            {loadState.error}
          </p>
        ) : null}
        {loadState.status === "loaded" && sections.length === 0 ? (
          <p className="artifact-review__status-line">This artifact file is empty.</p>
        ) : null}
        {loadState.status === "loaded" && sections.map((section) => {
          const sectionComments = commentsBySection.get(section.index) ?? [];
          const isEditingHere = editingSectionIndex === section.index;
          const sectionLabel = sectionDisplayLabel(section);
          return (
            <section
              key={`${artifact.path}:${section.index}`}
              className={`artifact-review__section${
                sectionComments.length > 0 || isEditingHere
                  ? " artifact-review__section--commented"
                  : ""
              }`}
              data-section-index={section.index}
            >
              {canReview ? (
                <div className="artifact-review__section-bar">
                  {sectionComments.length > 0 ? (
                    <span className="artifact-review__section-count">
                      {sectionComments.length}{" "}
                      {sectionComments.length === 1 ? "comment" : "comments"}
                    </span>
                  ) : null}
                  <button
                    type="button"
                    className="artifact-review__comment-trigger"
                    aria-label={`Add comment on ${sectionLabel}`}
                    disabled={busy}
                    onClick={(event) => openNewComment(section, event)}
                  >
                    <PlusIcon size={12} aria-hidden="true" />
                    <span>Comment</span>
                  </button>
                </div>
              ) : null}

              <ThreadMarkdown
                applications={props.applications}
                className="artifact-review__markdown"
                desktopApi={props.desktopApi}
                directoryPaths={props.directoryPaths}
                fileViewerContext={props.fileViewerContext}
                relativeLinkBase={relativeLinkBase}
                text={section.markdown}
              />

              {sectionComments.length > 0 ? (
                <ul className="artifact-review__comment-list" aria-label={`Comments on ${sectionLabel}`}>
                  {sectionComments.map((item) => (
                    <li key={item.id} className="artifact-review__comment-card">
                      <p className="artifact-review__comment-text">{item.comment}</p>
                      <div className="artifact-review__comment-actions">
                        <button
                          type="button"
                          className="artifact-review__ghost-btn"
                          aria-label={`Edit comment on ${sectionLabel}`}
                          disabled={busy}
                          onClick={(event) => openEditComment(item, event)}
                        >
                          <PencilIcon size={12} aria-hidden="true" />
                          <span>Edit</span>
                        </button>
                        <button
                          type="button"
                          className="artifact-review__ghost-btn"
                          aria-label={`Remove comment on ${sectionLabel}`}
                          disabled={busy}
                          onClick={() => removeComment(item.id)}
                        >
                          <TrashIcon size={12} aria-hidden="true" />
                          <span>Remove</span>
                        </button>
                      </div>
                    </li>
                  ))}
                </ul>
              ) : null}

              {isEditingHere ? (
                <div ref={inlineEditorRef} className="artifact-review__inline-editor">
                  <label className="artifact-review__field-label" htmlFor={inlineFieldId}>
                    {editingCommentId ? `Edit comment on ${sectionLabel}` : `Comment on ${sectionLabel}`}
                  </label>
                  <textarea
                    ref={inlineInputRef}
                    id={inlineFieldId}
                    className="artifact-review__textarea"
                    rows={3}
                    value={inlineCommentText}
                    placeholder="Write specific feedback for this section…"
                    disabled={busy}
                    aria-keyshortcuts="Meta+Enter Control+Enter"
                    onChange={(event) => setInlineCommentText(event.target.value)}
                    onKeyDown={(event) => handleInlineKeyDown(event, section)}
                  />
                  <div className="artifact-review__inline-editor-actions">
                    <span className="artifact-review__shortcut-hint" aria-hidden="true">
                      {saveShortcutLabel} to save
                    </span>
                    <button
                      type="button"
                      className="artifact-review__btn artifact-review__btn--secondary"
                      disabled={busy}
                      onClick={closeInlineCommentAndRefocus}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="artifact-review__btn artifact-review__btn--primary"
                      disabled={busy || !inlineCommentText.trim()}
                      onClick={() => saveInlineComment(section)}
                    >
                      {editingCommentId ? "Save comment" : "Add comment"}
                    </button>
                  </div>
                </div>
              ) : null}
            </section>
          );
        })}
      </div>

      {props.onApprove || props.onSendFeedback ? (
        <footer className="artifact-review__footer">
          {comments.length > 0 ? (
            <div className="artifact-review__draft-summary">
              <span>
                {comments.length} inline {comments.length === 1 ? "comment" : "comments"} ready
                {props.onApprove ? " · send or clear to approve" : ""}
              </span>
              <button
                type="button"
                className="artifact-review__ghost-btn"
                disabled={busy}
                onClick={clearAllComments}
              >
                Clear comments
              </button>
            </div>
          ) : null}

          <label className="artifact-review__sr-only" htmlFor={feedbackFieldId}>
            General review feedback or approval note
          </label>
          <textarea
            id={feedbackFieldId}
            className="artifact-review__textarea"
            rows={compact ? 2 : 3}
            value={generalFeedback}
            disabled={!canReview || busy}
            placeholder={
              props.reviewDisabled
                ? (props.reviewDisabledReason ?? "Replies are currently disabled for this thread.")
                : "Add general feedback or an optional approval note…"
            }
            onChange={(event) => {
              const nextValue = event.target.value;
              updateCurrentDraft((draft) => ({ ...draft, generalFeedback: nextValue }));
            }}
          />

          <div className="artifact-review__footer-bar">
            <div className="artifact-review__footer-status">
              {status ? (
                <span
                  role={status.tone === "error" ? "alert" : "status"}
                  className={
                    status.tone === "error"
                      ? "artifact-review__feedback-error"
                      : "artifact-review__feedback-ok"
                  }
                >
                  {status.text}
                </span>
              ) : props.reviewDisabled && props.reviewDisabledReason ? (
                <span className="artifact-review__feedback-muted">
                  {props.reviewDisabledReason}
                </span>
              ) : null}
            </div>

            <div className="artifact-review__footer-actions">
              {props.onSendFeedback ? (
                <button
                  type="button"
                  className={`artifact-review__btn ${
                    hasReviewContent
                      ? "artifact-review__btn--primary"
                      : "artifact-review__btn--secondary"
                  }`}
                  disabled={!canReview || busy || !hasReviewContent}
                  onClick={() => void handleSendFeedback()}
                >
                  {sending === "feedback"
                    ? "Sending…"
                    : comments.length > 0
                      ? `Send review (${comments.length})`
                      : "Request changes"}
                </button>
              ) : null}
              {props.onApprove ? (
                <button
                  type="button"
                  className={`artifact-review__btn ${
                    hasReviewContent
                      ? "artifact-review__btn--secondary"
                      : "artifact-review__btn--primary"
                  }`}
                  disabled={!canReview || busy || approveBlockedByComments}
                  onClick={() => void handleApprove()}
                >
                  <CheckIcon size={14} aria-hidden="true" />
                  <span>{sending === "approve" ? "Approving…" : "Approve"}</span>
                </button>
              ) : null}
            </div>
          </div>
        </footer>
      ) : null}
    </div>
  );
}
