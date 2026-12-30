import type {
  AppServerBackendKind,
  AppServerReviewContext,
  AppServerReviewFinding,
  AppServerReviewOutput,
  AppServerThreadReviewEntry,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopApplicationsSnapshot,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import { fileUrlForPath, formatPathRelativeToDirectories } from "@pwragent/shared/path-display";
import { reviewContextPullRequests } from "@pwragent/shared/contracts/thread-reviews";
import {
  DEFAULT_REVIEW_ARTIFACT_NAME,
  githubPullRequestArtifactsUrl,
  sanitizePullRequestArtifactUrl,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { ArtifactPageIcon, CheckIcon, PopoutIcon } from "../../icons";
import { useLocalFederationShortName } from "../../lib/federation-display-label";
import { readRendererFederationTarget } from "../../lib/federation-window";
import { openExternalUrl } from "../../lib/open-external-url";
import { normalizeReviewDisplayText } from "../../../../shared/review-command";
import {
  pullRequestReviewPromptUrl,
  reviewFindingPullRequests,
} from "../../../../shared/pull-request-review";
import {
  INVALID_REVIEW_JSON_MESSAGE,
  isReviewResultEntry,
  parsePlainReview,
  readReviewContent,
  reviewEntryFailure,
  reviewFindingTag,
} from "../../../../shared/review-output";
import { useTranscriptRunReviewAgain } from "./TranscriptReviewActionContext";
import { formatBackendLabel } from "../../lib/backend-label";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { useViewportTooltip } from "../../lib/useViewportTooltip";
import type { DesktopApi } from "../../lib/desktop-api";
import { isPendingEntryId } from "../../lib/pending-entry-id";
import type { ThreadLinkSource } from "../../lib/thread-links";
import { renderMarkdownToClipboardHtml } from "./markdown-clipboard-html";
import { matchReviewFindingItems } from "./review-finding-items";
import { ReviewProvenance } from "./ReviewProvenance";
import { buildReviewArtifact } from "./review-artifact";
import { transcriptDirectories } from "./transcript-directories";
import {
  formatFindingProvenance,
  formatReviewFindingForClipboard,
  formatReviewForClipboard,
  type ReviewClipboardModel,
} from "./review-clipboard";
import { ThreadMarkdown } from "./ThreadMarkdown";
import { TranscriptCopyButton } from "./TranscriptCopyButton";
import { TranscriptTime } from "./TranscriptTime";
import {
  ReviewFindingActions,
  ReviewFindingResolution,
  ReviewFindingState,
  ReviewAutoFixArmedRow,
  ReviewStatusRow,
  useReviewAutoFix,
  useTrackedReview,
} from "../thread-todos/review-tracking";

type TranscriptReviewProps = {
  applications?: DesktopApplicationsSnapshot;
  directoryPaths?: string[];
  desktopApi?: Pick<
    DesktopApi,
    | "copyRichText"
    | "copyText"
    | "openApplication"
    | "openMarkdownFileViewer"
    | "publishPullRequestReviewArtifact"
    | "readMarkdownFile"
  >;
  entry: AppServerThreadReviewEntry;
  parentThreadId?: string;
  parentThreadBackend?: AppServerBackendKind;
  fileViewerContext?: MarkdownFileViewerContext;
  threadLinkSource?: ThreadLinkSource;
};

/**
 * The percentage is fused into the verdict badge rather than standing beside it
 * as its own pill. Alone, "98% confidence" names no subject: a reader can take
 * it for a quality score on the code just as easily as for the reviewer's
 * confidence in its own verdict. Printed inside the verdict, it can only modify
 * the verdict.
 *
 * `normalizeReviewConfidenceScore` has already dropped values that cannot mean
 * anything, so an absent score here means the reviewer reported none and the
 * verdict is shown without a number.
 */
function formatVerdict(
  correctness: AppServerReviewOutput["overall_correctness"] | undefined,
  confidence: number | undefined,
): string | undefined {
  if (!correctness) {
    return undefined;
  }
  const verdict =
    correctness === "patch is correct" ? "Patch correct" : "Patch needs work";
  return confidence === undefined
    ? verdict
    : `${verdict} · ${Math.round(confidence * 100)}%`;
}

function formatVerdictTooltip(
  correctness: AppServerReviewOutput["overall_correctness"],
  confidence: number | undefined,
  reviewer: AppServerThreadReviewEntry["reviewer"],
): string {
  const verdict =
    correctness === "patch is correct"
      ? "the patch is correct"
      : "the patch needs work";
  const who = reviewer?.model?.trim() || "The reviewer";
  if (confidence === undefined) {
    return `${who} judged that ${verdict}. It reported no confidence in that judgement.`;
  }
  return `How sure ${who} is that its own verdict — ${verdict} — is right. It is not a score for the code, and not a judgement about whether the change is ready to merge.`;
}

function formatPath(path: string, directoryPaths: string[] | undefined): string {
  return formatPathRelativeToDirectories(normalizePath(path), directoryPaths);
}

/**
 * A finding's badge: its priority, else its category (Claude Code classifies
 * findings and never ranks them), else nothing.
 */
function FindingTag(props: { finding: AppServerReviewFinding; tag: string }) {
  const { priority } = props.finding;
  const variant = typeof priority === "number"
    ? priority >= 0 && priority <= 3 ? `p${priority}` : "unknown"
    : "category";
  return (
    <span className={`transcript-review__priority transcript-review__priority--${variant}`}>
      {props.tag}
    </span>
  );
}

/**
 * Enough of a reviewer-authored title to tell two controls on one card apart,
 * without making the button's accessible name — and its native tooltip — a
 * recital of a title the reader has already just read beside it.
 */
function findingLabel(title: string): string {
  const normalized = title.trim().replace(/\s+/gu, " ");
  return normalized.length > 60 ? `${normalized.slice(0, 59)}…` : normalized;
}

/**
 * Which reviewed pull requests changed a combined review's finding's file.
 * A fact about the captured diffs, not the reviewer's guess, so a file two
 * pull requests changed names both.
 */
function FindingPullRequests(props: {
  context: AppServerReviewContext | undefined;
  filePath: string;
}) {
  const pullRequests = reviewFindingPullRequests(props.filePath, props.context);
  if (!pullRequests) return null;
  return (
    <span className="transcript-review__finding-prs">
      {pullRequests.length > 0
        ? `In ${pullRequests.map((pr) => `#${pr.number}`).join(", ")}`
        : "No reviewed pull request changed this file"}
    </span>
  );
}

function shouldHideReviewBody(summary: string, review: string): boolean {
  const trimmedReview = review.trim();
  return (
    trimmedReview === "" ||
    trimmedReview === summary.trim() ||
    normalizeReviewDisplayText(trimmedReview) === summary.trim()
  );
}

/**
 * The transcript scrolls, so the CSS pseudo-element tooltip would be clipped
 * against the scroll container for any card near its top edge. The portalled
 * tooltip escapes it, and `aria-describedby` is what makes the explanation
 * reachable to a screen reader — the badge's own text is the verdict, and
 * folding the explanation into its label would rename the thing rather than
 * describe it.
 */
function ReviewVerdictBadge(props: {
  confidence: number | undefined;
  correctness: NonNullable<AppServerReviewOutput["overall_correctness"]>;
  reviewer: AppServerThreadReviewEntry["reviewer"];
  verdict: string;
}) {
  const tooltip = useViewportTooltip({ className: "viewport-tooltip" });
  const text = formatVerdictTooltip(
    props.correctness,
    props.confidence,
    props.reviewer
  );

  return (
    <>
      <span
        aria-describedby={tooltip.visible ? tooltip.tooltipId : undefined}
        className={`transcript-review__badge transcript-review__badge--${
          props.correctness === "patch is correct" ? "success" : "danger"
        }`}
        tabIndex={0}
        onBlur={tooltip.hide}
        onFocus={(event) => tooltip.show(event.currentTarget, text)}
        onMouseEnter={(event) =>
          tooltip.showAfterDelay(event.currentTarget, text)
        }
        onMouseLeave={tooltip.hide}
      >
        {props.verdict}
      </span>
      {tooltip.tooltipNode}
    </>
  );
}

export function TranscriptReview(props: TranscriptReviewProps) {
  const { review, reviewer, output: suppliedOutput, couldNotRun } = props.entry;
  const lifecycleFailure = reviewEntryFailure(props.entry);
  const resultEntry = isReviewResultEntry(props.entry) || couldNotRun !== undefined;
  const runReviewAgain = useTranscriptRunReviewAgain();
  const content = useMemo(
    () => {
      if (lifecycleFailure) return undefined;
      // The reviewer reported why it could not review. There is no verdict
      // to read, and its prose is the reason, not findings.
      if (couldNotRun) {
        return { explanation: couldNotRun.explanation, findings: [], output: undefined, invalid: false, partialTitle: undefined };
      }
      if (resultEntry || suppliedOutput) return readReviewContent({ review, reviewer, output: suppliedOutput });
      // Historical display-text entries may carry plain review comments. The
      // same field also labels starts whose instructions can include example JSON.
      return { ...parsePlainReview(review), output: undefined, invalid: false, partialTitle: undefined };
    },
    [couldNotRun, resultEntry, lifecycleFailure, review, reviewer, suppliedOutput],
  );
  const invalid = content?.invalid;
  const failure = lifecycleFailure ?? (invalid ? "failed" : undefined);
  // Pending text's links are relative to its author. Review operations
  // belong to the parent thread's owner.
  const linkSource = props.threadLinkSource;
  const reviewTarget = props.fileViewerContext?.federationTarget
    ?? (linkSource && !linkSource.authoredHere
      ? { scope: "remote" as const, instanceId: linkSource.instanceId }
      : undefined);
  const reviewThread = props.parentThreadId
    ? { backend: props.parentThreadBackend ?? "codex", threadId: props.parentThreadId,
        ...(reviewTarget?.scope === "remote" ? { federationTarget: reviewTarget } : {}),
      }
    : undefined;
  const trackable = !failure && (!content?.partialTitle || content.findings.length > 0) && !isPendingEntryId(props.entry.id) && resultEntry;
  const tracking = useTrackedReview(trackable ? reviewThread : undefined, { sourceKey: props.entry.id });
  const trackedReview = tracking.review;
  // A review still running: the owner says whether it will auto-fix.
  const runningTurnId = !failure && props.entry.turn?.status === "in_progress" ? props.entry.turn.id : undefined;
  const autoFix = useReviewAutoFix(runningTurnId ? reviewThread : undefined);
  const armed = runningTurnId !== undefined && autoFix.status?.armedTurnIds.includes(runningTurnId) === true;
  const nextStep = runningTurnId !== undefined ? autoFix.status?.nextSteps?.[runningTurnId] : undefined;
  const editorApplication = useMemo(
    () =>
      props.applications?.editors.find(
        (application) =>
          application.canOpenWorkspace &&
          application.id === props.applications?.preferredEditorId.value
      ) ?? props.applications?.editors.find((application) => application.canOpenWorkspace),
    [props.applications]
  );
  const openLocalFile = useCallback(
    (
      event: MouseEvent<HTMLAnchorElement>,
      targetPath: string,
      targetLine: number
    ): void => {
      if (!editorApplication || !props.desktopApi?.openApplication) {
        return;
      }

      event.preventDefault();
      void props.desktopApi
        .openApplication({
          applicationId: editorApplication.id,
          kind: "editor",
          targetPath,
          targetLine,
        })
        .catch((error: unknown) => {
          console.error("Failed to open review file link", error);
        });
    },
    [editorApplication, props.desktopApi]
  );
  const output = content?.output;
  const findings = useMemo(() => content?.findings ?? [], [content]);
  const trackedItems = tracking.review?.items;
  const findingItems = useMemo(
    () => trackedItems ? matchReviewFindingItems(findings, trackedItems) : [],
    [findings, trackedItems],
  );
  const findingCount = output?.findings.length;
  const displayText = props.entry.displayText;
  const summary = failure
    ? failure === "stopped" ? "Review stopped" : failure === "failed" ? "Review failed" : "Review did not complete"
    : couldNotRun ? "Review could not run"
    : content?.partialTitle ?? (displayText && pullRequestReviewPromptUrl(displayText)
      ? normalizeReviewDisplayText(displayText)
      : displayText) ??
    (findingCount === undefined
      ? "Code review"
      : `${findingCount} review ${findingCount === 1 ? "finding" : "findings"}`);
  const body = failure
    ? invalid ? INVALID_REVIEW_JSON_MESSAGE
      : "Run the review again and let it finish to get a result."
    // The status row below shows the reason while the tracked review is open.
    : couldNotRun ? (tracking.review?.couldNotRun && tracking.review.status === "open" ? "" : couldNotRun.explanation)
    : output?.overall_explanation ??
    (shouldHideReviewBody(summary, props.entry.review)
      ? ""
      : content?.explanation ?? props.entry.review);
  const verdict = formatVerdict(
    output?.overall_correctness,
    output?.overall_confidence_score,
  );
  const context = props.entry.context;
  const createdAt = props.entry.createdAt;
  const clipboardModel = useMemo<ReviewClipboardModel>(
    () => ({
      body,
      findings,
      summary,
      partialTitle: content?.partialTitle,
      ...(output?.overall_confidence_score === undefined
        ? {}
        : { confidence: output.overall_confidence_score }),
      ...(context ? { context } : {}),
      ...(output ? { correctness: output.overall_correctness } : {}),
      ...(createdAt === undefined ? {} : { createdAt }),
      ...(reviewer ? { reviewer } : {}),
    }),
    [body, content?.partialTitle, context, createdAt, findings, output, reviewer, summary],
  );
  // The transcript re-renders on every streamed delta, and a review with ten
  // findings would otherwise rebuild eleven Markdown documents each time.
  const reviewClipboardText = useMemo(
    () => formatReviewForClipboard(clipboardModel),
    [clipboardModel],
  );
  // Keyed by the finding itself rather than by position: a later change to
  // which findings render would silently mis-pair a parallel array, and the
  // paste is the first place anyone would notice.
  const findingClipboardTexts = useMemo(() => {
    // The footer is per-review, so it is built once for the whole list.
    const provenance = formatFindingProvenance(clipboardModel);
    return new Map(
      findings.map((finding) => [
        finding,
        formatReviewFindingForClipboard(clipboardModel, finding, provenance),
      ]),
    );
  }, [clipboardModel, findings]);
  const publishableGithubPr = useMemo(() => {
    if (
      failure
      || couldNotRun
      || !resultEntry
      || isPendingEntryId(props.entry.id)
      || reviewTarget?.scope === "remote"
      || Boolean(readRendererFederationTarget())
      || !props.desktopApi?.publishPullRequestReviewArtifact
    ) {
      return undefined;
    }
    const reviewedPrs = reviewContextPullRequests(context);
    if (reviewedPrs.length !== 1) return undefined;
    const candidate = reviewedPrs[0]!;
    const artifactsTabUrl = githubPullRequestArtifactsUrl(candidate);
    return artifactsTabUrl ? { pr: candidate, artifactsTabUrl } : undefined;
  }, [context, couldNotRun, failure, props.desktopApi?.publishPullRequestReviewArtifact, props.entry.id, resultEntry, reviewTarget?.scope]);
  const [publishState, setPublishState] = useState<
    | { status: "idle" }
    | { status: "publishing" }
    | { status: "published"; created: boolean; url: string }
    | { status: "error"; message: string }
  >({ status: "idle" });
  const publishSeqRef = useRef(0);
  const publishRowRef = useRef<HTMLDivElement>(null);
  const publishHeldFocusRef = useRef(false);
  // Provider item IDs can repeat across turns and threads on the same PR.
  // Scope both the pending response and the user's opt-in to this review.
  const publishScope = JSON.stringify([
    props.parentThreadBackend, props.parentThreadId, props.fileViewerContext?.key,
    props.entry.turn?.id, props.entry.id, publishableGithubPr?.artifactsTabUrl,
  ]);
  useEffect(() => {
    publishSeqRef.current += 1;
    publishHeldFocusRef.current = false;
    setPublishState({ status: "idle" });
  }, [publishScope]);
  // Offered only with evidence that the review ran here: a thread this machine
  // owns, still linked to the workspace the review names. A thread handed over
  // from a peer can hold reviews that ran on that peer.
  const localShortName = useLocalFederationShortName();
  const offeredMachineName = publishableGithubPr
    && props.fileViewerContext
    && context
    && localShortName
    && transcriptDirectories(props.directoryPaths, props.fileViewerContext).linked.has(context.workspacePath)
    ? localShortName
    : undefined;
  // Consent covers one name on one review, so a rename asks again.
  const [machineNameConsent, setMachineNameConsent] = useState<{ scope: string; name: string }>();
  // The card shows only its publish button. Pressing it asks about the name,
  // and only when there is one to offer; otherwise it publishes at once.
  const [choosingScope, setChoosingScope] = useState<string>();
  useEffect(() => {
    setMachineNameConsent(undefined);
    setChoosingScope(undefined);
  }, [publishScope, offeredMachineName]);
  const choosing = offeredMachineName !== undefined && choosingScope === publishScope;
  const publishOpenerRef = useRef<HTMLButtonElement>(null);
  const publishConfirmRef = useRef<HTMLButtonElement>(null);
  const publishChooserRef = useRef<HTMLDivElement>(null);
  const openedByPointerRef = useRef(false);
  useEffect(() => {
    if (choosing) publishConfirmRef.current?.focus({ preventScroll: true });
  }, [choosing]);
  // Publishing disables or unmounts the button that held focus. Give focus back
  // when the request settles, unless the operator has moved on.
  useEffect(() => {
    if (publishState.status === "publishing" || !publishHeldFocusRef.current) return;
    publishHeldFocusRef.current = false;
    if (document.activeElement === null || document.activeElement === document.body) {
      publishOpenerRef.current?.focus({ preventScroll: true });
    }
  }, [publishState]);
  const optionalMachineName = offeredMachineName !== undefined
    && machineNameConsent?.scope === publishScope
    && machineNameConsent.name === offeredMachineName
    ? offeredMachineName
    : undefined;
  const handlePublishReviewArtifact = useCallback(async () => {
    if (!publishableGithubPr || !props.desktopApi?.publishPullRequestReviewArtifact) return;
    const seq = ++publishSeqRef.current;
    publishHeldFocusRef.current = publishRowRef.current?.contains(document.activeElement) ?? false;
    setPublishState({ status: "publishing" });
    try {
      const response = await props.desktopApi.publishPullRequestReviewArtifact({
        pr: {
          provider: publishableGithubPr.pr.provider,
          org: publishableGithubPr.pr.org,
          repo: publishableGithubPr.pr.repo,
          number: publishableGithubPr.pr.number,
          url: publishableGithubPr.pr.url,
        },
        artifactName: DEFAULT_REVIEW_ARTIFACT_NAME,
        ...buildReviewArtifact(clipboardModel, publishableGithubPr.pr, props.entry.id, optionalMachineName),
      });
      if (seq !== publishSeqRef.current) return;
      if (response.ok) {
        const safeUrl = sanitizePullRequestArtifactUrl(
          response.artifact.url,
          publishableGithubPr.pr,
          response.artifact.number,
        ) ?? publishableGithubPr.artifactsTabUrl;
        setPublishState({ status: "published", created: response.created, url: safeUrl });
      } else {
        setPublishState({ status: "error", message: response.message });
      }
    } catch (error) {
      if (seq !== publishSeqRef.current) return;
      setPublishState({
        status: "error",
        message: error instanceof Error ? error.message : "Could not publish review artifact.",
      });
    }
  }, [clipboardModel, optionalMachineName, props.desktopApi, props.entry.id, publishableGithubPr]);
  const startPublish = (event: MouseEvent<HTMLButtonElement>): void => {
    if (offeredMachineName === undefined) {
      void handlePublishReviewArtifact();
      return;
    }
    openedByPointerRef.current = event.detail > 0;
    setChoosingScope(publishScope);
  };
  const confirmPublish = (): void => {
    setChoosingScope(undefined);
    void handlePublishReviewArtifact();
  };
  const cancelPublish = (): void => {
    flushSync(() => {
      setChoosingScope(undefined);
      setMachineNameConsent(undefined);
    });
    publishOpenerRef.current?.focus({ preventScroll: true });
  };
  useDismissableLayer({ open: choosing, onDismiss: cancelPublish, surfaceRef: publishChooserRef });

  return (
    <aside className="transcript-review" role="group" aria-label="Code review">
      <header className="transcript-review__header">
        <div className="transcript-review__copy">
          <p className="transcript-review__eyebrow">Review</p>
          <p className="transcript-review__summary">{summary}</p>
          {props.entry.context ? (
            <ReviewProvenance context={props.entry.context} />
          ) : null}
          {body ? (
            <ThreadMarkdown
              applications={props.applications}
              className="transcript-review__body"
              desktopApi={props.desktopApi}
              directoryPaths={props.directoryPaths}
              fileViewerContext={props.fileViewerContext}
              text={body}
              threadLinkSource={props.threadLinkSource}
            />
          ) : null}
        </div>
        <div className="transcript-review__header-actions">
          {props.entry.createdAt ? (
            <TranscriptTime className="transcript-message__time" timestamp={props.entry.createdAt} />
          ) : null}
          <TranscriptCopyButton
            className="transcript-copy-button--review"
            copiedLabel="Copied review"
            desktopApi={props.desktopApi}
            html={() => renderMarkdownToClipboardHtml(reviewClipboardText)}
            label="Copy review with what was reviewed"
            text={reviewClipboardText}
          />
        </div>
      </header>

      {output ? (
        <div className="transcript-review__meta" aria-label="Review summary">
          {verdict ? (
            <ReviewVerdictBadge
              confidence={output.overall_confidence_score}
              correctness={output.overall_correctness}
              reviewer={reviewer}
              verdict={verdict}
            />
          ) : null}
          <span className="transcript-review__badge">
            {findingCount} {findingCount === 1 ? "finding" : "findings"}
          </span>
        </div>
      ) : null}

      {reviewer ? (
        <div className="transcript-review__meta" aria-label="Review runtime">
          <span className="transcript-review__badge">
            {formatBackendLabel(reviewer.backend)}
          </span>
          {reviewer.model ? (
            <span className="transcript-review__badge">{reviewer.model}</span>
          ) : null}
          {reviewer.reasoningEffort ? (
            <span className="transcript-review__badge">
              {reviewer.reasoningEffort}
            </span>
          ) : null}
        </div>
      ) : null}

      {publishableGithubPr ? (
        <div className="transcript-review__artifact-publish">
          <div ref={publishRowRef} className="transcript-review__artifact-row">
            {choosing ? (
              <div
                ref={publishChooserRef}
                aria-label="Publish options"
                className="transcript-review__artifact-actions transcript-review__artifact-actions--choosing"
                role="group"
                // These controls appear under the pointer that opened them. The
                // rest of a double-click, or a held Enter, is not an answer.
                onClickCapture={(event) => {
                  if (event.detail <= 1) {
                    openedByPointerRef.current = false;
                  } else if (openedByPointerRef.current) {
                    event.preventDefault();
                    event.stopPropagation();
                  }
                }}
                onKeyDownCapture={(event) => {
                  if (event.key === "Enter" && event.repeat) event.preventDefault();
                }}
              >
                <button
                  ref={publishConfirmRef}
                  type="button"
                  className="transcript-review__artifact-button transcript-review__artifact-button--confirm"
                  onClick={confirmPublish}
                >
                  <ArtifactPageIcon aria-hidden="true" size={12} />
                  <span>Publish now</span>
                </button>
                <label className="composer__checkbox transcript-review__artifact-option">
                  <input
                    checked={optionalMachineName !== undefined}
                    type="checkbox"
                    onChange={(event) => setMachineNameConsent(
                      event.currentTarget.checked
                        ? { scope: publishScope, name: offeredMachineName }
                        : undefined,
                    )}
                  />
                  <span>Include machine name: <strong>{offeredMachineName}</strong></span>
                </label>
                <button
                  type="button"
                  className="transcript-review__artifact-button transcript-review__artifact-button--quiet"
                  onClick={cancelPublish}
                >
                  Cancel
                </button>
              </div>
            ) : publishState.status === "published" ? (
              <>
                <span className="transcript-review__artifact-status" role="status">
                  <CheckIcon aria-hidden="true" size={12} />
                  <span>
                    {publishState.created
                      ? `Published to #${publishableGithubPr.pr.number} Artifacts`
                      : `Updated #${publishableGithubPr.pr.number} Artifacts`}
                  </span>
                </span>
                <div className="transcript-review__artifact-actions">
                  <button
                    type="button"
                    className="transcript-review__artifact-button"
                    onClick={() => openExternalUrl(publishState.url)}
                  >
                    <span>Open artifact</span>
                    <PopoutIcon aria-hidden="true" size={11} />
                  </button>
                  <button
                    ref={publishOpenerRef}
                    type="button"
                    className="transcript-review__artifact-button transcript-review__artifact-button--quiet"
                    onClick={startPublish}
                  >
                    Republish
                  </button>
                </div>
              </>
            ) : (
              <button
                ref={publishOpenerRef}
                type="button"
                className="transcript-review__artifact-button"
                disabled={publishState.status === "publishing"}
                onClick={startPublish}
              >
                <ArtifactPageIcon aria-hidden="true" size={12} />
                <span>
                  {publishState.status === "publishing"
                    ? `Publishing to #${publishableGithubPr.pr.number} Artifacts…`
                    : `Publish to #${publishableGithubPr.pr.number} Artifacts`}
                </span>
              </button>
            )}
          </div>
          {publishState.status === "error" && !choosing ? (
            <p className="transcript-review__artifact-error" role="alert">
              {publishState.message}
            </p>
          ) : null}
        </div>
      ) : null}

      {trackable && trackedReview ? (
        <ReviewStatusRow
          review={trackedReview}
          busy={tracking.busy}
          update={tracking.update}
          {...(runReviewAgain ? { onRunAgain: () => runReviewAgain(trackedReview) } : {})}
        />
      ) : null}
      {runningTurnId !== undefined && (armed || nextStep) ? (
        <ReviewAutoFixArmedRow
          autoFix={armed}
          nextStep={nextStep}
          busy={autoFix.busy}
          error={autoFix.error}
          onDisarm={() => void autoFix.disarm(runningTurnId)}
        />
      ) : null}
      {trackable && tracking.error ? (
        <p className="review-status__error" role="alert">{tracking.error}</p>
      ) : null}

      {findings.length > 0 ? (
        <ol className="transcript-review__findings">
          {findings.map((finding, index) => {
            const item = findingItems[index];
            const range = finding.code_location.line_range;
            const absoluteFilePath = normalizePath(finding.code_location.absolute_file_path);
            const displayPath = formatPath(absoluteFilePath, props.directoryPaths);
            const tag = reviewFindingTag(finding);
            return (
              <li
                className="transcript-review__finding"
                key={`${finding.code_location.absolute_file_path}:${range.start}:${index}`}
              >
                <div
                  className={`transcript-review__finding-head${tag ? "" : " transcript-review__finding-head--untagged"}`}
                >
                  {tag ? <FindingTag finding={finding} tag={tag} /> : null}
                  <span className="transcript-review__finding-title">
                    {finding.title}
                  </span>
                  {tracking.review && item ? (
                    <ReviewFindingState review={tracking.review} item={item} />
                  ) : null}
                  <TranscriptCopyButton
                    className="transcript-copy-button--review-finding"
                    copiedLabel="Copied finding"
                    desktopApi={props.desktopApi}
                    html={() =>
                      renderMarkdownToClipboardHtml(
                        findingClipboardTexts.get(finding) ?? "",
                      )
                    }
                    label={`Copy finding: ${findingLabel(finding.title)}`}
                    text={findingClipboardTexts.get(finding) ?? ""}
                  />
                </div>
                <ThreadMarkdown
                  applications={props.applications}
                  className="transcript-review__finding-body"
                  desktopApi={props.desktopApi}
                  directoryPaths={props.directoryPaths}
                  fileViewerContext={props.fileViewerContext}
                  text={finding.body}
                  threadLinkSource={props.threadLinkSource}
                />
                <div className="transcript-review__finding-foot">
                  <div className="transcript-review__location">
                    <a
                      className="transcript-review__location-path"
                      href={`${fileUrlForPath(absoluteFilePath)}:${range.start}`}
                      onClick={(event) => {
                        openLocalFile(event, absoluteFilePath, range.start);
                      }}
                      rel="noopener noreferrer"
                      target="_blank"
                      title={`${absoluteFilePath}:${range.start}`}
                    >
                      {displayPath}
                    </a>
                    <span className="transcript-review__location-line">
                      {range.start === range.end
                        ? `Line ${range.start}`
                        : `Lines ${range.start}-${range.end}`}
                    </span>
                    <FindingPullRequests
                      context={props.entry.context}
                      filePath={finding.code_location.absolute_file_path}
                    />
                  </div>
                  {tracking.review && item ? (
                    <ReviewFindingActions
                      review={tracking.review}
                      item={item}
                      title={finding.title}
                      busy={tracking.busy}
                      update={tracking.update}
                    />
                  ) : null}
                </div>
                {tracking.review && item ? (
                  <ReviewFindingResolution
                    review={tracking.review}
                    item={item}
                    title={finding.title}
                    busy={tracking.busy}
                    update={tracking.update}
                  />
                ) : null}
              </li>
            );
          })}
        </ol>
      ) : output ? (
        <p className="transcript-review__empty">No findings.</p>
      ) : null}
    </aside>
  );
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/\/+$/, "");
}
