import { TranscriptDisclosureEntry } from "./transcript-disclosure-state";
import { memo, useEffect, useId, useMemo, useState } from "react";
import type {
  AppServerBackendKind,
  AppServerSkillSummary,
  AppServerThreadEntry,
  AppServerThreadImagePart,
} from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DesktopApplicationsSnapshot,
  MarkdownFileViewerContext,
} from "@pwragent/shared/contracts/settings";
import type { ThreadSubAgentSummary } from "@pwragent/shared/contracts/navigation";
import type { DesktopApi } from "../../lib/desktop-api";
import type { ThreadLinkSource } from "../../lib/thread-links";
import { TranscriptActivity, TranscriptActivityRun } from "./TranscriptActivity";
import { TranscriptImageTile, TranscriptMessage } from "./TranscriptMessage";
import { TranscriptPlan } from "./TranscriptPlan";
import { TranscriptReasoning } from "./TranscriptReasoning";
import { TranscriptReview } from "./TranscriptReview";
import { formatElapsedMs } from "./transcript-render-items";
import { collectThreadImageGallery } from "./thread-image-gallery";
import { buildWorkPhaseDisplayItems } from "./work-phase-display-items";

type TranscriptWorkPhaseGroupProps = {
  active?: boolean;
  activeLabelSuffix?: string;
  activeStartedAt?: number;
  activeVerb?: string;
  applications?: DesktopApplicationsSnapshot;
  collapsible: boolean;
  directoryPaths?: string[];
  desktopApi?: Pick<
    DesktopApi,
    "copyText" | "openApplication" | "openMarkdownFileViewer" | "readMarkdownFile" | "readThread"
  > & Partial<Pick<DesktopApi, "approveGuardianDeniedAction">>;
  entries: AppServerThreadEntry[];
  expanded: boolean;
  expandedActivityIds?: ReadonlySet<string>;
  expandedReasoningIds?: ReadonlySet<string>;
  fileViewerContext?: MarkdownFileViewerContext;
  label: string;
  parentThreadId?: string;
  parentThreadBackend?: AppServerBackendKind;
  skills: AppServerSkillSummary[];
  subAgents?: ThreadSubAgentSummary[];
  threadLinkSource?: ThreadLinkSource;
  toggleKey?: string;
  onActivityExpandedChange?: (activityId: string, expanded: boolean) => void;
  onReasoningExpandedChange?: (entryId: string, expanded: boolean) => void;
  onOpenImage?: (image: AppServerThreadImagePart) => void;
  onToggle: (toggleKey?: string) => void;
};

export const TranscriptWorkPhaseGroup = memo(function TranscriptWorkPhaseGroup(
  props: TranscriptWorkPhaseGroupProps
) {
  const hiddenRegionId = useId();
  const shouldRenderContent = !props.collapsible || props.expanded;
  const images = useMemo(
    () => shouldRenderContent ? [] : collectThreadImageGallery(props.entries),
    [props.entries, shouldRenderContent],
  );
  const displayItems = useMemo(
    () => shouldRenderContent ? buildWorkPhaseDisplayItems(props.entries) : [],
    [props.entries, shouldRenderContent],
  );

  return (
    <div
      className="transcript-work-phase-group"
      data-active={props.active || typeof props.activeStartedAt === "number" ? "true" : undefined}
      data-expanded={props.collapsible && props.expanded ? "true" : undefined}
    >
      {props.collapsible ? (
        // The row the toggle pins in while its group is open. The toggle is
        // only as wide as its label; the row spans the column, so nothing
        // scrolls past beside a pinned toggle.
        <div className="transcript-work-phase-group__header">
          <button
            type="button"
            className="transcript-work-phase-group__toggle"
            aria-controls={hiddenRegionId}
            aria-expanded={props.expanded}
            // A live review's visible text ticks every second; the name stays
            // the group label so it does not change under a screen reader.
            aria-label={props.label}
            onClick={() => props.onToggle(props.toggleKey)}
          >
            <span className="transcript-work-phase-group__chevron" aria-hidden="true" />
            <span>
              <TranscriptWorkPhaseGroupLabel
                activeLabelSuffix={props.activeLabelSuffix}
                activeStartedAt={props.activeStartedAt}
                activeVerb={props.activeVerb}
                label={props.label}
              />
            </span>
          </button>
        </div>
      ) : (
        <div className="transcript-work-phase-group__label">
          <TranscriptWorkPhaseGroupLabel
            activeLabelSuffix={props.activeLabelSuffix}
            activeStartedAt={props.activeStartedAt}
            activeVerb={props.activeVerb}
            label={props.label}
          />
        </div>
      )}
      {shouldRenderContent ? (
        <div id={hiddenRegionId} className="transcript-work-phase-group__content">
          {displayItems.map((item) => item.type === "activityRun" ? (
            <TranscriptActivityRun
              key={item.id}
              applications={props.applications}
              directoryPaths={props.directoryPaths}
              desktopApi={props.desktopApi}
              entries={item.entries}
              fileViewerContext={props.fileViewerContext}
              skills={props.skills}
              threadLinkSource={props.threadLinkSource}
            />
          ) : (
            <TranscriptDisclosureEntry.Provider key={item.entry.id} value={item.entry.id}>
              {renderEntry({
                applications: props.applications,
                directoryPaths: props.directoryPaths,
                desktopApi: props.desktopApi,
                entry: item.entry,
                expandedActivityIds: props.expandedActivityIds,
                expandedReasoningIds: props.expandedReasoningIds,
                fileViewerContext: props.fileViewerContext,
                onActivityExpandedChange: props.onActivityExpandedChange,
                onReasoningExpandedChange: props.onReasoningExpandedChange,
                onOpenImage: props.onOpenImage,
                parentThreadId: props.parentThreadId ?? "",
                parentThreadBackend: props.parentThreadBackend,
                skills: props.skills,
                subAgents: props.subAgents,
                threadLinkSource: props.threadLinkSource,
              })}
            </TranscriptDisclosureEntry.Provider>
          ))}
        </div>
      ) : images.length > 0 ? (
        <div className="transcript-work-phase-group__images" role="group" aria-label="Images from previous work">
          {images.map((image, index) => (
            <TranscriptImageTile
              key={image.url}
              desktopApi={props.desktopApi}
              imagePart={image}
              imageNumber={index + 1}
              layoutMode="strip"
              onOpenImage={props.onOpenImage}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
});

TranscriptWorkPhaseGroup.displayName = "TranscriptWorkPhaseGroup";

function TranscriptWorkPhaseGroupLabel(props: {
  activeLabelSuffix?: string;
  activeStartedAt?: number;
  activeVerb?: string;
  label: string;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (typeof props.activeStartedAt !== "number") {
      return undefined;
    }

    setNow(Date.now());
    const interval = window.setInterval(() => {
      setNow(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(interval);
    };
  }, [props.activeStartedAt]);

  if (typeof props.activeStartedAt !== "number") {
    return props.label;
  }

  return `${props.activeVerb ?? "Working"} for ${formatElapsedMs(now - props.activeStartedAt)}${props.activeLabelSuffix ?? ""}`;
}

function renderEntry(params: {
  applications?: DesktopApplicationsSnapshot;
  directoryPaths?: string[];
  desktopApi?: Pick<
    DesktopApi,
    "copyText" | "openApplication" | "openMarkdownFileViewer" | "readMarkdownFile" | "readThread"
  > & Partial<Pick<DesktopApi, "approveGuardianDeniedAction">>;
  entry: AppServerThreadEntry;
  expandedActivityIds?: ReadonlySet<string>;
  expandedReasoningIds?: ReadonlySet<string>;
  fileViewerContext?: MarkdownFileViewerContext;
  onActivityExpandedChange?: (activityId: string, expanded: boolean) => void;
  onReasoningExpandedChange?: (entryId: string, expanded: boolean) => void;
  parentThreadId: string;
  parentThreadBackend?: AppServerBackendKind;
  skills: AppServerSkillSummary[];
  subAgents?: ThreadSubAgentSummary[];
  threadLinkSource?: ThreadLinkSource;
  onOpenImage?: (image: AppServerThreadImagePart) => void;
}) {
  const entry = params.entry;
  return entry.type === "activity" ? (
    <TranscriptActivity
      key={entry.id}
      applications={params.applications}
      directoryPaths={params.directoryPaths}
      desktopApi={params.desktopApi}
      entry={entry}
      expanded={params.expandedActivityIds?.has(entry.id)}
      fileViewerContext={params.fileViewerContext}
      onExpandedChange={params.onActivityExpandedChange}
      onOpenImage={params.onOpenImage}
      skills={params.skills}
      threadLinkSource={params.threadLinkSource}
    />
  ) : entry.type === "plan" ? (
    <TranscriptPlan
      key={entry.id}
      applications={params.applications}
      desktopApi={params.desktopApi}
      directoryPaths={params.directoryPaths}
      entry={entry}
      fileViewerContext={params.fileViewerContext}
      threadLinkSource={params.threadLinkSource}
    />
  ) : entry.type === "reasoning" ? (
    <TranscriptReasoning
      key={entry.id}
      applications={params.applications}
      desktopApi={params.desktopApi}
      directoryPaths={params.directoryPaths}
      entry={entry}
      expanded={(params.expandedReasoningIds ?? params.expandedActivityIds)?.has(entry.id)}
      fileViewerContext={params.fileViewerContext}
      instanceId={params.threadLinkSource?.instanceId}
      onExpandedChange={params.onReasoningExpandedChange ?? params.onActivityExpandedChange}
      skills={params.skills}
      threadLinkSource={params.threadLinkSource}
    />
  ) : entry.type === "review" ? (
    <TranscriptReview
      key={entry.id}
      applications={params.applications}
      directoryPaths={params.directoryPaths}
      desktopApi={params.desktopApi}
      entry={entry}
      parentThreadId={params.parentThreadId}
      parentThreadBackend={params.parentThreadBackend}
      fileViewerContext={params.fileViewerContext}
      threadLinkSource={params.threadLinkSource}
    />
  ) : (
    <TranscriptMessage
      key={entry.id}
      applications={params.applications}
      desktopApi={params.desktopApi}
      directoryPaths={params.directoryPaths}
      fileViewerContext={params.fileViewerContext}
      message={entry}
      parentThreadId={params.parentThreadId}
      parentThreadBackend={params.parentThreadBackend}
      skills={params.skills}
      subAgents={params.subAgents}
      threadLinkSource={params.threadLinkSource}
      onOpenImage={params.onOpenImage}
    />
  );
}
