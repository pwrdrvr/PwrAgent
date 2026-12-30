import {
  buildPullRequestStatusKey,
  type PrSummary,
} from "@pwragent/shared/contracts/navigation";
import {
  pullRequestArtifactKey,
  type ParsedPullRequestArtifactLink,
} from "@pwragent/shared/contracts/pull-request-artifacts";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  elementRect,
  sidebarPrCardBridge,
  type BridgedHoverCard,
} from "../../lib/hover-card-bridge";
import { observeElementVisibility } from "../../lib/observe-element-visibility";
import { openExternalUrl } from "../../lib/open-external-url";
import {
  resolvePullRequestArtifactItem,
  usePullRequestArtifactsList,
} from "../../lib/pull-request-artifacts-store";
import { useTranscriptPullRequestState } from "../../lib/transcript-pr-status";
import {
  TOOLTIP_HOVER_DELAY_MS,
  useViewportTooltip,
  type TooltipKeep,
} from "../../lib/useViewportTooltip";
import { ChipContextMenu, type ChipContextMenuPosition } from "../chrome/ChipContextMenu";
import { PrArtifactCard } from "./PrArtifactCard";
import { PrArtifactChipFace, type ArtifactMarkKind } from "./PrArtifactChipFace";
import {
  buildArtifactChipAriaLabel,
  buildArtifactContextMenuItems,
  describeArtifactFormat,
  resolveArtifactOpenUrl,
} from "./pr-artifact-format";
import {
  useArtifactShelfStore,
  useRegisterArtifactMention,
} from "./pr-artifact-shelf-context";
import { useTranscriptPrContext } from "./transcript-pr-context";

/**
 * Inline GitHub PR Artifact chip for item (`.../pull/<N>/artifacts/<K>`) and
 * tab (`.../pull/<N>/artifacts`) links in transcript Markdown.
 *
 * - Keeps the author's link text before and after hydration (Rule 1); only a
 *   bare URL or autolink gets the hydrated artifact name / fallback (Rule 2).
 * - Opens a 2-page hover card (Artifact first, parent Pull Request on page 2).
 * - Falls back to the plain authored link when the list confirms `hasMore=false`
 *   and the artifact number is missing.
 */
export const PrArtifactLinkChip = memo(function PrArtifactLinkChip(props: {
  link: ParsedPullRequestArtifactLink;
  /** Non-empty authored link text when distinct from the URL (Rule 1). */
  authoredLabel?: string;
  /** The plain authored anchor, rendered if the artifact is confirmed missing. */
  fallback: ReactNode;
  onOpen?: (url: string) => void;
}) {
  const { authoredLabel, fallback } = props;
  const openUrl = props.onOpen ?? openExternalUrl;
  // Markdown re-parses the href on every render, so `props.link` is a new
  // object each time. Keep the first one for as long as it names the same
  // link: a new identity would re-register this mention with the shelf (moving
  // it to the end of first-mention order) and resubscribe the list store.
  const linkIdentity = `${pullRequestArtifactKey(props.link)} ${props.link.url}`;
  const stableLinkRef = useRef({ identity: linkIdentity, link: props.link });
  if (stableLinkRef.current.identity !== linkIdentity) {
    stableLinkRef.current = { identity: linkIdentity, link: props.link };
  }
  const link = stableLinkRef.current.link;
  const artifactKey = useMemo(() => pullRequestArtifactKey(link), [link]);

  // Register this mention with the enclosing message's shelf store.
  useRegisterArtifactMention(link, authoredLabel);
  const shelfStore = useArtifactShelfStore();

  const prFallback: PrSummary = useMemo(() => ({
    provider: link.pr.provider,
    org: link.pr.org,
    repo: link.pr.repo,
    number: link.pr.number,
    state: "unknown",
    url: link.pr.url,
  }), [link.pr.number, link.pr.org, link.pr.provider, link.pr.repo, link.pr.url]);
  const prKey = useMemo(() => buildPullRequestStatusKey(prFallback), [prFallback]);

  const [interest, setInterest] = useState({ key: artifactKey, seen: false, visible: false });
  const onVisibilityChange = useCallback((visible: boolean) => {
    setInterest((previous) => previous.key === artifactKey && previous.visible === visible
      ? previous
      : {
          key: artifactKey,
          seen: (previous.key === artifactKey && previous.seen) || visible,
          visible,
        });
  }, [artifactKey]);
  const activeInterest = interest.key === artifactKey
    ? interest
    : { seen: false, visible: false };

  const { snapshot: listSnapshot, onCardOpen, retry } = usePullRequestArtifactsList(
    link.pr,
    activeInterest,
  );
  const { pr } = useTranscriptPullRequestState(prFallback, activeInterest);
  const { branchDrift, watch, merge } = useTranscriptPrContext(pr, prKey);

  const itemResolution = link.kind === "item"
    ? resolvePullRequestArtifactItem(listSnapshot, link.artifactNumber)
    : undefined;
  const isMissing = itemResolution?.status === "missing";

  const triggerRef = useRef<HTMLSpanElement>(null);
  const hoverSourceRef = useRef({});
  const suppressFocusOpenRef = useRef(false);

  useEffect(() => {
    const element = triggerRef.current;
    if (!element || isMissing) return;
    return observeElementVisibility(element, onVisibilityChange);
  }, [isMissing, onVisibilityChange]);

  useEffect(() => {
    const element = triggerRef.current;
    if (!element || !shelfStore || isMissing) return;
    return shelfStore.registerElement(artifactKey, element);
  }, [artifactKey, isMissing, shelfStore]);

  useEffect(() => {
    const source = hoverSourceRef.current;
    return () => {
      shelfStore?.setLinked(artifactKey, source, false);
    };
  }, [artifactKey, shelfStore]);

  const [contextMenuPosition, setContextMenuPosition] = useState<ChipContextMenuPosition>();

  const cardPointer = {
    onPointerEnter: () => {
      sidebarPrCardBridge.enterCard(bridgeCardRef.current);
      shelfStore?.setLinked(artifactKey, hoverSourceRef.current, true);
    },
    onPointerLeave: () => {
      sidebarPrCardBridge.leaveCard(bridgeCardRef.current);
      shelfStore?.setLinked(artifactKey, hoverSourceRef.current, false);
    },
  };
  const cardLabel = link.kind === "tab"
    ? `Artifacts on #${link.pr.number}`
    : itemResolution?.status === "ready"
      ? itemResolution.item.name
      : authoredLabel || `Artifact #${link.artifactNumber}`;

  const tooltip = useViewportTooltip({
    className: "pr-status-card pr-artifact-card",
    interactive: {
      dialogLabel: cardLabel,
      ...cardPointer,
      bridge: true,
      claimEscape: true,
    },
  });
  const hideTooltip = tooltip.hide;
  const updateTooltip = tooltip.update;
  const visible = tooltip.visible;

  const bridgeCardRef = useRef<BridgedHoverCard>({ hide: hideTooltip });
  bridgeCardRef.current.hide = hideTooltip;
  bridgeCardRef.current.getRect = () => elementRect(tooltip.getElement());

  const dismissCard = useCallback((options?: { returnFocusToChip?: boolean }): void => {
    if (options?.returnFocusToChip) {
      suppressFocusOpenRef.current = true;
    }
    hideTooltip();
    shelfStore?.setLinked(artifactKey, hoverSourceRef.current, false);
    if (options?.returnFocusToChip) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [artifactKey, hideTooltip, shelfStore]);

  // A press on the card's own text sends focus to <body>, not into the card.
  // While the pointer is on the card it stays open for that drag or
  // selection; the hover bridge closes it once the pointer leaves.
  const pointerHoldsCard = useCallback(
    (): boolean => tooltip.getElement()?.matches(":hover") ?? false,
    [tooltip],
  );

  const handleCardBlurOutside = useCallback((event: FocusEvent<HTMLDivElement>): void => {
    const nextFocus = event.relatedTarget as Node | null;
    const cardEl = tooltip.getElement();
    if (cardEl?.contains(nextFocus) || nextFocus === triggerRef.current) {
      return;
    }
    if (nextFocus === null && pointerHoldsCard()) {
      return;
    }
    suppressFocusOpenRef.current = false;
    hideTooltip();
  }, [hideTooltip, pointerHoldsCard, tooltip]);

  const relayoutCard = useCallback((keep?: TooltipKeep): void => {
    updateTooltip(latestCardRef.current, keep ? { keep } : undefined);
  }, [updateTooltip]);

  const card = (
    <PrArtifactCard
      link={link}
      authoredLabel={authoredLabel}
      listSnapshot={listSnapshot}
      pr={pr}
      branchDrift={branchDrift}
      watch={watch}
      merge={merge}
      onOpen={openUrl}
      onDismiss={dismissCard}
      onRetry={retry}
      onLayoutChange={relayoutCard}
      onBlurOutside={handleCardBlurOutside}
    />
  );
  const latestCardRef = useRef(card);
  latestCardRef.current = card;

  // Push fresh artifact or PR data into an already-open card without remounting it.
  const cardKey = [
    artifactKey,
    authoredLabel,
    listSnapshot.status,
    listSnapshot.status === "ready"
      ? `${listSnapshot.fetchedAt}:${listSnapshot.hasMore}:${listSnapshot.artifacts.length}:${listSnapshot.refreshing}`
      : listSnapshot.status === "error" || listSnapshot.status === "signed_out"
        ? `${listSnapshot.fetchedAt}:${listSnapshot.code}`
        : "",
    pr.org,
    pr.repo,
    pr.number,
    pr.title,
    pr.state,
    pr.checkState,
    pr.lifecycleState,
    pr.headSha,
    pr.headRefName,
    pr.baseRefName,
    pr.url,
    pr.additions,
    pr.deletions,
    pr.changedFiles,
    pr.commitCount,
    pr.createdAt,
    pr.mergedAt,
    pr.closedAt,
    pr.reviewState,
    pr.mergeState,
    pr.checksStillRunning,
    pr.mergeQueue?.state,
    pr.mergeQueue?.kind,
    pr.allowedMergeMethods?.join(","),
    pr.viewerCanMerge,
    pr.mergeProtectionBlocked,
    pr.viewerCanMergeAsAdmin,
    pr.labels?.join(","),
    branchDrift?.baseBranch,
    branchDrift?.behind,
    branchDrift?.ahead,
    branchDrift?.upstreamBranch,
    branchDrift?.upstreamBehind,
    watch?.ci?.runAttempt,
    watch?.ci?.notifyOn.join(","),
    Boolean(watch?.ci),
    Boolean(watch?.terminal),
    Boolean(watch?.autoFix),
    watch?.autoFixBlocked?.reason,
    watch?.autoFixBlocked?.reason === "handled_by_other_thread"
      ? watch.autoFixBlocked.threadTitle
      : watch?.autoFixBlocked?.reason === "held" ? watch.autoFixBlocked.detail
      : undefined,
    merge?.thread.backend,
    merge?.thread.threadId,
    merge?.thread.federationTarget?.scope === "remote" ? merge.thread.federationTarget.instanceId : undefined,
    JSON.stringify(merge?.threadLink),
    Boolean(merge?.service),
  ].join("|");
  const mergeBuildWatch = watch?.mergeBuild;
  const pushedCardRef = useRef<{ key: string; mergeBuildWatch: typeof mergeBuildWatch } | undefined>(undefined);
  useEffect(() => {
    const previous = pushedCardRef.current;
    const moved = previous?.key !== cardKey || previous.mergeBuildWatch !== mergeBuildWatch;
    pushedCardRef.current = { key: cardKey, mergeBuildWatch };
    if (moved && visible) {
      updateTooltip(latestCardRef.current);
    }
  }, [cardKey, mergeBuildWatch, updateTooltip, visible]);

  useEffect(() => {
    if (!isMissing) return;
    onVisibilityChange(false);
    dismissCard();
    sidebarPrCardBridge.hidden(bridgeCardRef.current);
  }, [dismissCard, isMissing, onVisibilityChange]);

  useEffect(() => {
    const bridgeCard = bridgeCardRef.current;
    if (visible) {
      sidebarPrCardBridge.shown(bridgeCard);
      onCardOpen();
    } else {
      sidebarPrCardBridge.hidden(bridgeCard);
    }
  }, [onCardOpen, visible]);

  useEffect(() => {
    const bridgeCard = bridgeCardRef.current;
    return () => sidebarPrCardBridge.hidden(bridgeCard);
  }, []);

  // Confirmed missing artifact -> revert to the plain authored link.
  if (isMissing) {
    return <>{fallback}</>;
  }

  // Derive chip face presentation.
  let markKind: ArtifactMarkKind = "pending";
  let dataState: "loading" | "ready" | "error" = "loading";
  let chipLabel: string;
  let countText: string | undefined;
  let formatInfo = undefined;
  let tabCount: { total: number; hasMore: boolean } | undefined;
  let unavailable = false;

  if (link.kind === "tab") {
    markKind = "tab";
    chipLabel = authoredLabel || "Artifacts";
    if (listSnapshot.status === "ready") {
      dataState = "ready";
      countText = `${listSnapshot.artifacts.length}${listSnapshot.hasMore ? "+" : ""}`;
      tabCount = { total: listSnapshot.artifacts.length, hasMore: listSnapshot.hasMore };
    } else if (listSnapshot.status === "error" || listSnapshot.status === "signed_out") {
      dataState = "error";
      unavailable = true;
    } else {
      dataState = "loading";
    }
  } else {
    const resolved = itemResolution!;
    if (resolved.status === "ready") {
      dataState = "ready";
      formatInfo = describeArtifactFormat(resolved.item.type);
      markKind = formatInfo?.kind ?? "pending";
      chipLabel = authoredLabel || resolved.item.name;
    } else if (resolved.status === "error" || resolved.status === "signed_out") {
      dataState = "error";
      markKind = "pending";
      unavailable = true;
      chipLabel = authoredLabel || `Artifact #${link.artifactNumber}`;
    } else {
      dataState = "loading";
      markKind = "pending";
      chipLabel = authoredLabel || `Artifact #${link.artifactNumber}`;
    }
  }

  const resolvedOpenUrl = resolveArtifactOpenUrl(
    link,
    itemResolution?.status === "ready" ? itemResolution.item : undefined,
  );
  const ariaLabel = buildArtifactChipAriaLabel({
    link,
    label: chipLabel,
    format: formatInfo,
    count: tabCount,
    unavailable,
  });

  const handleActivate = (
    event: MouseEvent<HTMLSpanElement> | KeyboardEvent<HTMLSpanElement>,
  ): void => {
    event.preventDefault();
    event.stopPropagation();
    dismissCard();
    event.currentTarget.blur();
    openUrl(resolvedOpenUrl);
  };

  return (
    <>
      <span
        ref={triggerRef}
        role="button"
        tabIndex={0}
        aria-haspopup="menu"
        aria-label={ariaLabel}
        aria-describedby={visible ? tooltip.tooltipId : undefined}
        className="pr-chip pr-chip--artifact"
        data-pr-chip=""
        data-pr-artifact-chip={link.kind}
        data-pr-url={resolvedOpenUrl}
        data-pr-chip-label={authoredLabel || undefined}
        data-artifact-key={artifactKey}
        data-state={dataState}
        data-hover-card-trigger=""
        draggable={false}
        onBlur={(event) => {
          const cardEl = tooltip.getElement();
          const nextFocus = event.relatedTarget as Node | null;
          if (nextFocus === null && pointerHoldsCard()) {
            return;
          }
          if (!cardEl || !cardEl.contains(nextFocus)) {
            suppressFocusOpenRef.current = false;
            hideTooltip();
            shelfStore?.setLinked(artifactKey, hoverSourceRef.current, false);
          }
        }}
        onClick={handleActivate}
        onContextMenu={(event) => {
          event.preventDefault();
          event.stopPropagation();
          window.getSelection()?.removeAllRanges();
          dismissCard();
          const rect = event.currentTarget.getBoundingClientRect();
          setContextMenuPosition({
            x: event.clientX,
            y: event.clientY,
            anchorTop: rect.top,
          });
        }}
        onDragStart={(event) => event.preventDefault()}
        onFocus={(event) => {
          if (suppressFocusOpenRef.current) {
            return;
          }
          tooltip.show(event.currentTarget, latestCardRef.current);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            handleActivate(event);
            return;
          }
          if (event.key === "Escape" && visible) {
            event.preventDefault();
            event.stopPropagation();
            dismissCard({ returnFocusToChip: true });
            return;
          }
          if (event.key === "Tab" && !event.shiftKey && visible) {
            const cardEl = tooltip.getElement();
            const firstFocusable = cardEl?.querySelector<HTMLElement>(
              '.pr-artifact-card__page[aria-hidden="false"] button:not([disabled]):not([tabindex="-1"]), .pr-artifact-card__dot[aria-selected="true"]',
            );
            if (firstFocusable) {
              event.preventDefault();
              firstFocusable.focus();
            }
          }
        }}
        onMouseDown={(event) => {
          if (event.button === 0) {
            event.preventDefault();
          }
        }}
        onMouseEnter={(event) => {
          suppressFocusOpenRef.current = false;
          shelfStore?.setLinked(artifactKey, hoverSourceRef.current, true);
          const wait = sidebarPrCardBridge.enterTrigger(
            bridgeCardRef.current,
            event.currentTarget,
            TOOLTIP_HOVER_DELAY_MS,
          );
          if (wait === 0) {
            tooltip.show(event.currentTarget, latestCardRef.current);
            return;
          }
          sidebarPrCardBridge.delaying(bridgeCardRef.current);
          tooltip.showAfterDelay(
            event.currentTarget,
            () => {
              sidebarPrCardBridge.takeOver(bridgeCardRef.current);
              return latestCardRef.current;
            },
            wait,
          );
        }}
        onMouseLeave={() => {
          shelfStore?.setLinked(artifactKey, hoverSourceRef.current, false);
          if (visible) {
            sidebarPrCardBridge.leaveTrigger(bridgeCardRef.current);
            return;
          }
          hideTooltip();
        }}
      >
        <PrArtifactChipFace
          markKind={markKind}
          label={chipLabel}
          prNumber={link.pr.number}
          countText={countText}
        />
      </span>
      {tooltip.tooltipNode}
      {contextMenuPosition && triggerRef.current ? (
        <ChipContextMenu
          items={buildArtifactContextMenuItems(link, resolvedOpenUrl, openUrl)}
          onClose={() => setContextMenuPosition(undefined)}
          position={contextMenuPosition}
          returnFocusTo={triggerRef.current}
        />
      ) : null}
    </>
  );
});
