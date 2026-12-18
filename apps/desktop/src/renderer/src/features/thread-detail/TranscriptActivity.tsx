import {
  detailDisclosureKey, subagentDisclosureKey, TranscriptDisclosureEntry,
  useForgetTranscriptDisclosure, useTranscriptDisclosure,
} from "./transcript-disclosure-state";
import { Fragment, memo, useId } from "react";
import { TranscriptMcpApp } from "./TranscriptMcpApp";
import { useDiffIntent } from "./transcript-diff-reads";
import { useTranscriptActivityDetails } from "../../lib/useTranscriptActivityDetails";
import type {
  AppServerSkillSummary,
  AppServerThreadActivityDetail,
  AppServerThreadActivityEntry,
  AppServerThreadImagePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopApplicationsSnapshot,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ThreadLinkSource } from "../../lib/thread-links";
import { formatArtifactVersion, httpsArtifactUrl } from "@pwragent/shared/thread-artifacts";
import { formatBrowserUrlDisplay } from "@pwragent/shared/codex-browser-use";
import {
  containsRtlOrBidi,
  elideActivityDisplayPath,
  formatActivityText,
  parseActivityPathLabel,
  splitBidiSafeFileName,
  type ActivityPathLabelParts,
} from "./activity-path-display";
import { buildBrowserUsePresentation } from "./codex-browser-completion";
import { ThreadMarkdown } from "./ThreadMarkdown";
import {
  buildBrowserUseCopyText,
  TranscriptBrowserUseActivity,
} from "./TranscriptBrowserUseActivity";
import {
  commandOutputDisclosureKey,
  describePullRequestWatchTool,
  isThreadReferenceToolDetail,
  TranscriptCommandOutput,
  TranscriptPullRequestWatchActivity,
  TranscriptThreadToolActivity,
} from "./TranscriptCommandOutput";
import { TranscriptCopyButton } from "./TranscriptCopyButton";
import { TranscriptTime } from "./TranscriptTime";
import { TranscriptDiff } from "./TranscriptDiff";
import { TranscriptGuardianReview } from "./TranscriptGuardianReview";
import { TranscriptImageGrid } from "./TranscriptImageTile";

type TranscriptActivityProps = {
  applications?: DesktopApplicationsSnapshot;
  desktopApi?: Pick<
    DesktopApi,
    | "copyText"
    | "openApplication"
    | "openMarkdownFileViewer"
    | "readMarkdownFile"
    | "readThread"
  > & Partial<Pick<DesktopApi, "approveGuardianDeniedAction">>;
  directoryPaths?: string[];
  entry: AppServerThreadActivityEntry;
  expanded?: boolean;
  fileViewerContext?: MarkdownFileViewerContext;
  onOpenImage?: (image: AppServerThreadImagePart) => void;
  onExpandedChange?: (activityId: string, expanded: boolean) => void;
  skills?: AppServerSkillSummary[];
  threadLinkSource?: ThreadLinkSource;
};

export const TranscriptActivity = memo(function TranscriptActivity(props: TranscriptActivityProps) {
  const detailsId = useId();
  const forgetDisclosure = useForgetTranscriptDisclosure();
  const [uncontrolledExpanded, setUncontrolledExpanded] = useTranscriptDisclosure(`activity:${props.entry.id}`);
  const isExpanded = props.expanded ?? uncontrolledExpanded;
  const details = useTranscriptActivityDetails({ entry: props.entry, expanded: isExpanded, desktopApi: props.desktopApi, instanceId: props.threadLinkSource?.instanceId });
  const entry = details.entry;
  const hasDetails = Boolean(entry.detailsRef)
    || (entry.details.length > 0 && !hasOnlyRepeatedLabel(entry));
  const images = entry.details.flatMap((detail) => detail.images ?? []);
  const activityCopyText = buildActivityCopyText(entry);
  const displaySummary = formatActivityText(
    entry.summary,
    entry.details,
    props.directoryPaths,
  );
  const directDetail = resolveSingleDirectDetail(
    entry,
    props.directoryPaths,
    displaySummary,
  );
  const intent = useDiffIntent(directDetail?.fileDiff, details.prefetch);
  const summaryPathParts = parseActivityPathLabel(
    displaySummary,
    entry.details,
    props.directoryPaths,
  );
  const deniedGuardianReviews = entry.details
    .map((detail) => detail.guardianReview)
    .filter(
      (review): review is NonNullable<AppServerThreadActivityDetail["guardianReview"]> =>
        review?.status === "denied",
    );
  const imageGenerationDetails = entry.details.filter(
    (detail): detail is AppServerThreadActivityDetail & {
      imageGeneration: NonNullable<AppServerThreadActivityDetail["imageGeneration"]>;
    } => Boolean(detail.imageGeneration),
  );
  const hasTransparentImageBackground = imageGenerationDetails.some(
    (detail) => detail.imageGeneration.transparentBackground === true,
  );
  const className =
    entry.tone === "warning" || deniedGuardianReviews.length > 0
      ? "transcript-activity transcript-activity--warning"
      : "transcript-activity";

  const prWatch = directDetail && !entry.detailsRef
    ? describePullRequestWatchTool(directDetail)
    : undefined;
  if (directDetail && !directDetail.mcpAppResourceUri && prWatch) {
    return (
      <TranscriptPullRequestWatchActivity
        createdAt={entry.createdAt}
        detail={directDetail}
        expanded={isExpanded}
        presentation={prWatch}
        onExpandedChange={(expanded) => {
          if (props.expanded !== undefined) {
            props.onExpandedChange?.(entry.id, expanded);
            return;
          }
          setUncontrolledExpanded(expanded);
        }}
      />
    );
  }

  if (directDetail && !directDetail.mcpAppResourceUri && !entry.detailsRef && isThreadReferenceToolDetail(directDetail)) {
    return (
      <TranscriptThreadToolActivity
        applications={props.applications}
        createdAt={entry.createdAt}
        desktopApi={props.desktopApi}
        detail={directDetail}
        directoryPaths={props.directoryPaths}
        expanded={isExpanded}
        fileViewerContext={props.fileViewerContext}
        skills={props.skills}
        threadLinkSource={props.threadLinkSource}
        onExpandedChange={(expanded) => {
          if (props.expanded !== undefined) {
            props.onExpandedChange?.(entry.id, expanded);
            return;
          }
          setUncontrolledExpanded(expanded);
        }}
      />
    );
  }

  const toggleExpanded = (): void => {
    const nextExpanded = !isExpanded;
    if (!nextExpanded) {
      for (const detail of entry.details) {
        forgetDisclosure(detailDisclosureKey(detail.id));
        forgetDisclosure(subagentDisclosureKey(detail.id));
        if (detail.command) forgetDisclosure(commandOutputDisclosureKey(detail.id));
      }
    }
    if (props.expanded !== undefined) {
      props.onExpandedChange?.(entry.id, nextExpanded);
      return;
    }
    setUncontrolledExpanded(nextExpanded);
  };

  const browserUse = entry.browserUse ?? buildBrowserUsePresentation(entry);
  if (browserUse) {
    return (
      <TranscriptBrowserUseActivity
        browserUse={browserUse}
        copyText={buildBrowserUseCopyText(entry, browserUse)}
        desktopApi={props.desktopApi}
        detailsContent={renderActivityDetails({
          details,
          detailsId,
          directDetail,
          entry,
          hasDetails,
          isExpanded,
          props,
        })}
        intent={intent}
        detailsId={detailsId}
        displaySummary={displaySummary}
        entry={entry}
        hasDetails={hasDetails}
        imagesContent={renderActivityImages(images, props.onOpenImage, false, props.desktopApi)}
        isExpanded={isExpanded}
        onOpenImage={props.onOpenImage}
        onToggleExpanded={toggleExpanded}
      />
    );
  }

  return (
    <aside
      className={className}
      data-expanded={hasDetails && isExpanded ? "true" : undefined}
    >
      <header className="transcript-activity__header">
        {hasDetails ? (
          <>
            <button
              type="button"
              className="transcript-activity__toggle"
              aria-controls={detailsId}
              {...intent}
              aria-expanded={isExpanded}
              onClick={toggleExpanded}
            >
              <span className="transcript-activity__chevron" aria-hidden="true" />
              <ActivityLabelText
                className="transcript-activity__label"
                parts={summaryPathParts}
                text={displaySummary}
              />
            </button>
            <span className="transcript-activity__header-actions">
              {directDetail?.fileDiff && !entry.detailsRef ? (
                <span className="transcript-activity__detail-stats" aria-label="File diff summary">
                  <span className="transcript-activity__detail-stat transcript-activity__detail-stat--removed">
                    -{directDetail.fileDiff.removals.toLocaleString()}
                  </span>
                  <span className="transcript-activity__detail-stat transcript-activity__detail-stat--added">
                    +{directDetail.fileDiff.additions.toLocaleString()}
                  </span>
                </span>
              ) : null}
              {directDetail?.fileDiff
                && !directDetail.command
                && !entry.detailsRef
                && directDetail.status
                && directDetail.status !== "completed" ? (
                <span
                  className={[
                    "transcript-activity__detail-status",
                    `transcript-activity__detail-status--${directDetail.status}`
                  ].join(" ")}
                >
                  {formatActivityDetailStatus(directDetail.status)}
                </span>
              ) : null}
              <TranscriptCopyButton
                className="transcript-copy-button--activity"
                copiedLabel="Copied activity"
                desktopApi={props.desktopApi}
                label="Copy activity"
                text={activityCopyText}
              />
              {entry.createdAt ? (
                <TranscriptTime className="transcript-activity__time" timestamp={entry.createdAt} />
              ) : null}
            </span>
          </>
        ) : (
          <>
            <ActivityLabelText
              className="transcript-activity__label"
              parts={summaryPathParts}
              text={displaySummary}
            />
            <span className="transcript-activity__header-actions">
              <TranscriptCopyButton
                className="transcript-copy-button--activity"
                copiedLabel="Copied activity"
                desktopApi={props.desktopApi}
                label="Copy activity"
                text={activityCopyText}
              />
              {entry.createdAt ? (
                <TranscriptTime className="transcript-activity__time" timestamp={entry.createdAt} />
              ) : null}
            </span>
          </>
        )}
      </header>

      {deniedGuardianReviews.map((review) => (
        <TranscriptGuardianReview
          key={review.reviewId}
          desktopApi={props.desktopApi}
          review={review}
          threadLinkSource={props.threadLinkSource}
        />
      ))}
      {renderActivityImages(images, props.onOpenImage, hasTransparentImageBackground, props.desktopApi)}
      {renderImageGenerationMetadata(imageGenerationDetails)}
      {renderActivityDetails({
        details,
        detailsId,
        directDetail,
        entry,
        hasDetails,
        isExpanded,
        props,
      })}
    </aside>
  );
});

function renderImageGenerationMetadata(
  details: Array<
    AppServerThreadActivityDetail & {
      imageGeneration: NonNullable<AppServerThreadActivityDetail["imageGeneration"]>;
    }
  >,
) {
  if (details.length === 0) return null;
  const rows = details.filter((detail) => {
    const meta = detail.imageGeneration;
    return Boolean(
      meta.revisedPrompt
      || meta.savedPath
      || meta.transparentBackground
      || meta.failureMessage
      || (detail.status === "in_progress" && !(detail.images && detail.images.length > 0)),
    );
  });
  if (rows.length === 0) return null;

  return (
    <div className="transcript-image-generation">
      {rows.map((detail) => {
        const meta = detail.imageGeneration;
        return (
          <div key={detail.id} className="transcript-image-generation__item">
            {meta.revisedPrompt ? (
              <p className="transcript-image-generation__prompt">{meta.revisedPrompt}</p>
            ) : null}
            <div className="transcript-image-generation__meta">
              {detail.status === "in_progress" && !(detail.images && detail.images.length > 0) ? (
                <span className="transcript-image-generation__badge">
                  {meta.status === "partial_image" ? "Rendering preview…" : "Generating image…"}
                </span>
              ) : null}
              {meta.transparentBackground ? (
                <span className="transcript-image-generation__badge">
                  Transparent background
                </span>
              ) : null}
              {meta.savedPath ? (
                <code className="transcript-image-generation__path">{meta.savedPath}</code>
              ) : null}
            </div>
            {meta.failureMessage ? (
              <p className="transcript-image-generation__error" role="alert">
                {meta.failureMessage}
              </p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function renderActivityImages(
  images: AppServerThreadImagePart[],
  onOpenImage: TranscriptActivityProps["onOpenImage"],
  transparentBackground = false,
  desktopApi?: Pick<DesktopApi, "copyText">,
) {
  if (images.length === 0) return null;
  return (
    <TranscriptImageGrid
      align="start"
      ariaLabelForIndex={(index) => `Expand tool result image ${index + 1}`}
      buttonClassName={
        transparentBackground
          ? "transcript-activity__image-button transcript-activity__image-button--transparent"
          : "transcript-activity__image-button"
      }
      className="transcript-activity__images"
      desktopApi={desktopApi}
      forceTransparentBackground={transparentBackground}
      imageClassName="transcript-activity__image"
      images={images}
      onOpenImage={onOpenImage}
    />
  );
}

function renderActivityDetails(params: {
  details: ReturnType<typeof useTranscriptActivityDetails>;
  detailsId: string;
  directDetail: AppServerThreadActivityDetail | undefined;
  entry: AppServerThreadActivityEntry;
  hasDetails: boolean;
  isExpanded: boolean;
  props: TranscriptActivityProps;
}) {
  const { details, detailsId, directDetail, entry, hasDetails, isExpanded, props } = params;
  if (isExpanded && details.error) {
    return (
      <div id={detailsId} className="transcript-activity__detail-body" role="alert">
        {details.error}{" "}
        <button
          type="button"
          className="transcript-activity__detail-toggle"
          onClick={() => {
            void details.load().catch(() => undefined);
          }}
        >
          Retry
        </button>
      </div>
    );
  }
  if (isExpanded && entry.detailsRef) {
    return (
      <div id={detailsId} className="transcript-activity__detail-body" data-transcript-search-pending role="status">
        Loading activity details…
      </div>
    );
  }
  if (hasDetails && directDetail && isExpanded) {
    return (
      <div id={detailsId} className="transcript-activity__detail-body">
        {directDetail.mcpAppResourceUri && <TranscriptMcpApp turnId={entry.turn?.id} itemId={directDetail.id} resourceUri={directDetail.mcpAppResourceUri} />}
        {directDetail.fileDiff ? (
          <TranscriptDiff
            hideHeader
            detail={directDetail}
            directoryPaths={props.directoryPaths}
          />
        ) : null}
        {directDetail.command ? (
          <TranscriptCommandOutput
            applications={props.applications}
            desktopApi={props.desktopApi}
            detail={directDetail}
            directoryPaths={props.directoryPaths}
            fileViewerContext={props.fileViewerContext}
            skills={props.skills}
            threadLinkSource={props.threadLinkSource}
          />
        ) : null}
      </div>
    );
  }
  if (hasDetails && isExpanded) {
    return (
      <ul id={detailsId} className="transcript-activity__details">
        {entry.details.map((detail) => (
          <TranscriptActivityDetailRow
            key={detail.id}
            turnId={entry.turn?.id}
            applications={props.applications}
            desktopApi={props.desktopApi}
            detail={detail}
            directoryPaths={props.directoryPaths}
            fileViewerContext={props.fileViewerContext}
            skills={props.skills}
            threadLinkSource={props.threadLinkSource}
          />
        ))}
      </ul>
    );
  }
  return null;
}

type TranscriptActivityRunProps = Omit<
  TranscriptActivityProps,
  "entry" | "expanded" | "onExpandedChange" | "onOpenImage"
> & {
  entries: AppServerThreadActivityEntry[];
};

/**
 * A run of one-call activities inside a work group, drawn as the rows of one
 * batched activity. A model that makes one tool call per step otherwise
 * stacks a collapsible header per call, each hiding a single row, under a
 * group toggle that already folds them all.
 */
export const TranscriptActivityRun = memo(function TranscriptActivityRun(
  props: TranscriptActivityRunProps,
) {
  return (
    <aside className="transcript-activity transcript-activity--run">
      <ul className="transcript-activity__details">
        {props.entries.map(entry => (
          <TranscriptDisclosureEntry.Provider key={entry.id} value={entry.id}>
            {entry.details.map(detail => (
              <TranscriptActivityDetailRow
                key={detail.id}
                turnId={entry.turn?.id}
                applications={props.applications}
                desktopApi={props.desktopApi}
                detail={detail}
                directoryPaths={props.directoryPaths}
                fileViewerContext={props.fileViewerContext}
                skills={props.skills}
                threadLinkSource={props.threadLinkSource}
              />
            ))}
          </TranscriptDisclosureEntry.Provider>
        ))}
      </ul>
    </aside>
  );
});

TranscriptActivityRun.displayName = "TranscriptActivityRun";

function TranscriptActivityDetailRow(props: {
  turnId?: string;
  applications?: DesktopApplicationsSnapshot;
  desktopApi?: TranscriptActivityProps["desktopApi"];
  detail: AppServerThreadActivityDetail;
  directoryPaths?: string[];
  fileViewerContext?: MarkdownFileViewerContext;
  skills?: AppServerSkillSummary[];
  threadLinkSource?: ThreadLinkSource;
}) {
  const nestedId = useId();
  const forgetDisclosure = useForgetTranscriptDisclosure();
  const [isDetailExpanded, setDetailExpanded] = useTranscriptDisclosure(detailDisclosureKey(props.detail.id));
  const detail = props.detail;
  const intent = useDiffIntent(detail.fileDiff);
  const hasNestedDetails = Boolean(detail.fileDiff || detail.command);
  const markdown = detail.markdown?.trim();
  const displayLabel = formatActivityText(
    detail.label,
    [detail],
    props.directoryPaths,
  );
  const detailPathParts = parseActivityPathLabel(
    displayLabel,
    [detail],
    props.directoryPaths,
  );
  const markdownContent =
    markdown && !hasNestedDetails ? (
      <ThreadMarkdown
        applications={props.applications}
        className="transcript-activity__detail-markdown"
        desktopApi={props.desktopApi}
        directoryPaths={props.directoryPaths}
        fileViewerContext={props.fileViewerContext}
        skills={props.skills}
        text={markdown}
        threadLinkSource={props.threadLinkSource}
      />
    ) : null;
  const artifactDetail = !hasNestedDetails ? detail.artifact : undefined;
  const safeDetailUrl = httpsArtifactUrl(detail.url);
  const label = renderDetailLabel({
    artifactDetail,
    detailUrl: detail.url,
    safeDetailUrl,
    hasNestedDetails,
    displayLabel,
    detailPathParts,
  });

  return (
    <li
      className="transcript-activity__detail"
      data-expanded={hasNestedDetails && isDetailExpanded ? "true" : undefined}
    >
      {markdownContent && !detail.fileDiff && !detail.status ? (
        detail.hookRunId ? <div>{label}{markdownContent}</div> : markdownContent
      ) : (
        <div className="transcript-activity__detail-row">
          {hasNestedDetails ? (
            <button
              type="button"
              className="transcript-activity__detail-toggle"
              aria-controls={nestedId}
              {...intent}
              aria-expanded={isDetailExpanded}
              onClick={() => {
                if (isDetailExpanded) {
                  forgetDisclosure(subagentDisclosureKey(detail.id));
                  if (detail.command) forgetDisclosure(commandOutputDisclosureKey(detail.id));
                }
                setDetailExpanded(!isDetailExpanded);
              }}
            >
              <span className="transcript-activity__chevron" aria-hidden="true" />
              {label}
            </button>
          ) : (
            markdownContent ?? label
          )}
          {detail.browserUse?.url && /^https?:\/\//i.test(detail.browserUse.url)
            && !displayLabel.includes(formatBrowserUrlDisplay(detail.browserUse.url)) ? (
            <a
              className="transcript-browser-use__detail-url"
              href={detail.browserUse.url}
              target="_blank"
              rel="noreferrer"
              title={detail.browserUse.url}
            >
              {formatBrowserUrlDisplay(detail.browserUse.url)}
            </a>
          ) : null}
          {detail.fileDiff ? (
            <span className="transcript-activity__detail-stats" aria-label="File diff summary">
              <span className="transcript-activity__detail-stat transcript-activity__detail-stat--removed">
                -{detail.fileDiff.removals.toLocaleString()}
              </span>
              <span className="transcript-activity__detail-stat transcript-activity__detail-stat--added">
                +{detail.fileDiff.additions.toLocaleString()}
              </span>
            </span>
          ) : null}
          {detail.status ? (
            <span
              className={[
                "transcript-activity__detail-status",
                `transcript-activity__detail-status--${detail.status}`
              ].join(" ")}
            >
              {formatActivityDetailStatus(detail.status)}
            </span>
          ) : null}
        </div>
      )}
      {hasNestedDetails && isDetailExpanded ? (
        <div id={nestedId} className="transcript-activity__detail-body">
          {detail.mcpAppResourceUri && <TranscriptMcpApp turnId={props.turnId} itemId={detail.id} resourceUri={detail.mcpAppResourceUri} />}
          {detail.fileDiff ? (
            <TranscriptDiff
              hideHeader
              detail={detail}
              directoryPaths={props.directoryPaths}
            />
          ) : null}
          {detail.command ? (
            <TranscriptCommandOutput
              applications={props.applications}
              desktopApi={props.desktopApi}
              detail={detail}
              directoryPaths={props.directoryPaths}
              fileViewerContext={props.fileViewerContext}
              skills={props.skills}
              threadLinkSource={props.threadLinkSource}
            />
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

function ActivityLabelText(props: {
  className: string;
  parts: ActivityPathLabelParts | undefined;
  text: string;
}) {
  if (!props.parts) {
    return <span className={props.className}>{props.text}</span>;
  }
  const { verb, dirPrefix, fileName, fullPath, suffix } = props.parts;
  const display = elideActivityDisplayPath(dirPrefix, fileName);
  const isolateSegments = containsRtlOrBidi(display.dirPrefix) || containsRtlOrBidi(display.fileName);
  return (
    <span className={props.className} title={fullPath}>
      <span className="transcript-activity__verb">{verb}</span>
      {" "}
      <span className="transcript-activity__path" dir="ltr">
        {display.dirPrefix ? (
          <span className="transcript-activity__path-dir">
            {renderPathSegmentsWithBreaks(display.dirPrefix, isolateSegments)}
          </span>
        ) : null}
        <span className="transcript-activity__path-name">
          {isolateSegments ? renderBidiSafeFileName(display.fileName) : display.fileName}
        </span>
      </span>
      {suffix ? (
        <span className="transcript-activity__suffix" dir="ltr">
          {suffix}
        </span>
      ) : null}
    </span>
  );
}

/**
 * Splits a directory prefix on `/` and `\` to insert `<wbr />` break
 * opportunities right after separators (preventing ugly mid-filename wraps on
 * narrow panes) and wraps individual segments in `<bdi>` when RTL/bidi text is
 * present so mixed-direction paths keep their logical directory order.
 */
function renderPathSegmentsWithBreaks(dirPrefix: string, isolateSegments: boolean) {
  const parts = dirPrefix.split(/([\\/])/);
  return parts.map((part, index) => {
    if (!part) {
      return null;
    }
    if (part === "/" || part === "\\") {
      return (
        <Fragment key={index}>
          {part}
          <wbr />
        </Fragment>
      );
    }
    return isolateSegments ? (
      <bdi key={index}>{part}</bdi>
    ) : (
      <Fragment key={index}>{part}</Fragment>
    );
  });
}

/**
 * Isolates an RTL filename stem separately from its ASCII extension (e.g.
 * `تقرير_مالي_2026` + `.md`) inside a `dir="ltr"` path so the Arabic/Hebrew
 * stem reads naturally RTL without flipping `.md` to the left edge.
 */
function renderBidiSafeFileName(fileName: string) {
  const { stem, ltrSuffix } = splitBidiSafeFileName(fileName);
  if (!ltrSuffix) {
    return <bdi>{stem}</bdi>;
  }
  return (
    <>
      <bdi>{stem}</bdi>
      <span dir="ltr">{ltrSuffix}</span>
    </>
  );
}

function renderDetailLabel(params: {
  artifactDetail: AppServerThreadActivityDetail["artifact"];
  detailUrl?: string;
  safeDetailUrl?: string;
  hasNestedDetails: boolean;
  displayLabel: string;
  detailPathParts: ReturnType<typeof parseActivityPathLabel>;
}) {
  const { artifactDetail, detailUrl, safeDetailUrl, hasNestedDetails, displayLabel, detailPathParts } = params;
  if (artifactDetail && !hasNestedDetails) {
    if (artifactDetail.change === "deleted") {
      return (
        <span className="transcript-activity__detail-label">
          {displayLabel}
        </span>
      );
    }
    if (safeDetailUrl && artifactDetail.change !== "touched") {
      if (artifactDetail.change === "read" && artifactDetail.title) {
        return (
          <span className="transcript-activity__detail-label transcript-activity__artifact-detail">
            <span className="transcript-activity__artifact-prefix">Read </span>
            <a
              className="transcript-activity__artifact-link"
              href={safeDetailUrl}
              target="_blank"
              rel="noreferrer"
            >
              {artifactDetail.title}
            </a>
          </span>
        );
      }
      const version = artifactDetail.change === "updated"
        ? formatArtifactVersion(artifactDetail.version)
        : undefined;
      const pageName = artifactDetail.pageName?.trim() || undefined;
      const linkText =
        artifactDetail.change === "updated"
          ? artifactDetail.title
            ? `Updated ${artifactDetail.title}`
            : "Updated an artifact"
          : artifactDetail.change === "opened"
            ? artifactDetail.title
              ? `Opened ${artifactDetail.title}`
              : "Opened an artifact"
            : artifactDetail.title
              ? `Published ${artifactDetail.title}`
              : artifactDetail.change === "unchanged" || artifactDetail.change === "created"
                ? "Published an artifact"
                : displayLabel;
      return (
        <span className="transcript-activity__detail-label transcript-activity__artifact-detail">
          <a
            className="transcript-activity__artifact-link"
            href={safeDetailUrl}
            target="_blank"
            rel="noreferrer"
          >
            {linkText}
          </a>
          {artifactDetail.change === "unchanged" ? (
            <span className="transcript-activity__artifact-meta">{" · no changes"}</span>
          ) : (
            <>
              {version ? (
                <span className="transcript-activity__artifact-meta">{` · ${version}`}</span>
              ) : null}
              {pageName ? (
                <>
                  <span className="transcript-activity__artifact-meta">{" · "}</span>
                  <span className="transcript-activity__artifact-page">{pageName}</span>
                </>
              ) : null}
            </>
          )}
        </span>
      );
    }
  }
  if (detailUrl && !hasNestedDetails) {
    return (
      <a
        className="transcript-activity__detail-label"
        href={detailUrl}
        target="_blank"
        rel="noreferrer"
      >
        {displayLabel}
      </a>
    );
  }
  return (
    <ActivityLabelText
      className="transcript-activity__detail-label"
      parts={detailPathParts}
      text={displayLabel}
    />
  );
}

function hasOnlyRepeatedLabel(entry: AppServerThreadActivityEntry): boolean {
  const detail = entry.details.length === 1 ? entry.details[0] : undefined;
  if (!detail || detail.label.trim() !== entry.summary.trim()) {
    return false;
  }
  const command = detail.command;
  const hasCommandDetails = command && (
    command.source !== "tool"
    || command.displayCommand.trim() !== detail.label.trim()
    || command.rawCommand !== undefined
    || command.output !== undefined
    || command.exitCode !== undefined
    || command.durationMs !== undefined
    || command.cwd !== undefined
    || command.subAgent !== undefined
  );
  const isPathOnlyEdit = detail.kind === "write"
    && (detail.status === undefined || detail.status === "completed");
  return !hasCommandDetails
    && !detail.mcpAppResourceUri
    && !detail.browserUse
    && !detail.guardianReview
    && !detail.imageGeneration
    && !detail.fileDiff
    && !detail.markdown
    && !detail.url
    && (!detail.path || isPathOnlyEdit)
    && !detail.images?.length
    && (!detail.status || isPathOnlyEdit);
}

export function resolveSingleDirectDetail(
  entry: AppServerThreadActivityEntry,
  directoryPaths?: string[],
  displaySummary?: string,
): AppServerThreadActivityEntry["details"][number] | undefined {
  const detail = entry.details.length === 1 ? entry.details[0] : undefined;
  if (
    !detail
    || (!detail.command && !detail.fileDiff)
    || detail.markdown
    || detail.url
  ) {
    return undefined;
  }
  const normalizedSummary = entry.summary.trim().toLowerCase();
  const normalizedDetailLabel = detail.label.trim().toLowerCase();
  if (normalizedDetailLabel === normalizedSummary) {
    return detail;
  }
  const formattedSummary = (
    displaySummary ?? formatActivityText(entry.summary, entry.details, directoryPaths)
  ).trim().toLowerCase();
  const formattedDetailLabel = formatActivityText(
    detail.label,
    [detail],
    directoryPaths,
  ).trim().toLowerCase();
  return formattedDetailLabel === formattedSummary ? detail : undefined;
}

function buildActivityCopyText(entry: AppServerThreadActivityEntry): string {
  const lines = [entry.summary];
  for (const detail of entry.details) {
    lines.push(detail.label);
    if (detail.imageGeneration?.revisedPrompt) {
      lines.push(detail.imageGeneration.revisedPrompt);
    }
    if (detail.imageGeneration?.savedPath) {
      lines.push(detail.imageGeneration.savedPath);
    }
    if (detail.imageGeneration?.failureMessage) {
      lines.push(detail.imageGeneration.failureMessage);
    }
  }
  return lines.filter((text) => text.trim().length > 0).join("\n");
}

function formatActivityDetailStatus(
  status: NonNullable<AppServerThreadActivityEntry["status"]>
): string {
  if (status === "in_progress") {
    return "Running";
  }
  if (status === "completed") {
    return "Done";
  }
  return status[0]?.toUpperCase() ? `${status[0].toUpperCase()}${status.slice(1)}` : status;
}
