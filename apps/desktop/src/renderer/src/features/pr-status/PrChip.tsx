import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { CloseIcon, EyeIcon, MergeQueueIcon } from "../../icons";
import {
  cardIsBesideSidebar,
  elementRect,
  sidebarAnchorRect,
  sidebarPrCardBridge,
  type BridgedHoverCard,
} from "../../lib/hover-card-bridge";
import { TOOLTIP_HOVER_DELAY_MS, useViewportTooltip, type TooltipKeep } from "../../lib/useViewportTooltip";
import { observeElementVisibility } from "../../lib/observe-element-visibility";
import { statusPulseRef } from "../../lib/status-pulse";
import type { PrChipWatch } from "../pr-watches/useThreadPrWatchIndicators";
import { PrCardActions, type PrCardMerge } from "./PrCardActions";
import { PrChipContextMenu } from "./PrChipContextMenu";
import type { PrBranchDrift } from "./pr-branch-drift";
import {
  prChipModifierClasses,
  prStatusLabel,
  resolvePrChipPresentation,
  resolvePrChipQueueBadge,
  type PrChipQueueBadge,
} from "./pr-chip-state";
import { PrStatusCard } from "./PrStatusCard";
import { prNumberLabel } from "./pr-rollup";
import { showsStackTag, stackMembershipForPr } from "../stacks/stack-pr-data";
import { StackTag } from "../stacks/StackTag";

type PrChipProps = {
  pr: PrSummary;
  /** Render the org/repo prefix when the PR needs repository context. */
  showRepoPrefix: boolean;
  /**
   * Set when the chip is rendered next to explicit status pills (the Pull
   * Requests card). The chip then DEFERS draft + merge-conflict to those
   * pills: the dot stays mirrored to the check state — so it agrees with the
   * sibling "Checks …" pill instead of competing with it — and the draft bar
   * is dropped. Standalone chips (sidebar rows) leave this off and surface
   * draft / conflict on the chip itself, since there are no pills there.
   */
  withStatusPills?: boolean;
  statusOverride?: string;
  /**
   * The thread branch's base drift, when this is the PR on that branch. The
   * card shows it as its Local branch section.
   */
  branchDrift?: PrBranchDrift;
  /**
   * What wakes this chip's thread for the PR. A CI watch draws the eye; the
   * card lists every kind. Keep its identity stable for unchanged data, or the
   * memo stops bailing out.
   */
  watch?: PrChipWatch;
  onOpen: (url: string) => void;
  onOpenContextMenu?: (
    pr: PrSummary,
    position: { x: number; y: number; anchorTop?: number },
  ) => void;
  onDetach?: (pr: PrSummary) => void;
  /**
   * Keeps Delete and the menu's Detach but draws no ✕. Minimal's title line
   * has no room for it.
   */
  hideDetachButton?: boolean;
  /**
   * The card the pointer can enter: its footer offers Copy URL, Detach with
   * `onDetach`, and the merge control with `merge`. `sidebarPrCardBridge`
   * keeps one such card up at a time, on any surface.
   */
  cardActions?: boolean;
  /**
   * Where an actionable card opens. `sidebar` (the default) opens beside the
   * sidebar, clear of its rows. `inline` opens above or below the chip, with
   * a hover bridge across the gap: a transcript or rail chip.
   */
  cardPlacement?: "sidebar" | "inline";
  /**
   * The card's footer can merge the PR: its thread has the PR attached and
   * the window merges. Keep its identity stable for unchanged data.
   */
  merge?: PrCardMerge;
  /**
   * Told when the enterable card opens and closes. A surface that hides
   * itself once the pointer leaves it (the unpinned context rail) holds
   * still while the pointer is on the card, which portals outside it.
   */
  onCardOpenChange?: (open: boolean) => void;
  stackThread?: NavigationThreadSummary;
  /**
   * The chip's thread, for its own menu (no `onOpenContextMenu`): that menu
   * then offers the thread's watch actions as well as the copy items.
   */
  menuThread?: NavigationThreadSummary;
  showStackTag?: boolean;
  onVisibilityChange?: (visible: boolean) => void;
};

export const PrChip = memo(function PrChip(props: PrChipProps) {
  const { pr, stackThread } = props;
  const stack = stackThread && stackMembershipForPr(stackThread, pr);
  const contextMenuInvokerRef = useRef<HTMLSpanElement>(null);
  const onVisibilityChange = props.onVisibilityChange;
  useEffect(() => {
    const element = contextMenuInvokerRef.current;
    if (element && onVisibilityChange) {
      return observeElementVisibility(element, onVisibilityChange);
    }
  }, [onVisibilityChange]);
  const [contextMenuPosition, setContextMenuPosition] = useState<{
    x: number;
    y: number;
    anchorTop?: number;
  }>();
  const cardActions = Boolean(props.cardActions);
  const inlineCard = cardActions && props.cardPlacement === "inline";
  const cardPointer = {
    onPointerEnter: () => sidebarPrCardBridge.enterCard(bridgeCardRef.current),
    onPointerLeave: () => sidebarPrCardBridge.leaveCard(bridgeCardRef.current),
  };
  const tooltipController = useViewportTooltip(!cardActions
    ? { className: "pr-status-card" }
    : inlineCard
      ? { className: "pr-status-card", interactive: { ...cardPointer, bridge: true } }
      : {
        className: "pr-status-card",
        placement: "beside",
        getAnchorRect: sidebarAnchorRect,
        interactive: cardPointer,
      });
  const hideTooltip = tooltipController.hide;
  // This chip's card, as the shared bridge knows it.
  const bridgeCardRef = useRef<BridgedHoverCard>({ hide: hideTooltip });
  bridgeCardRef.current.hide = hideTooltip;
  bridgeCardRef.current.getRect = () => elementRect(tooltipController.getElement());
  const updateTooltip = tooltipController.update;
  const label = prNumberLabel(pr, props.showRepoPrefix);
  const repoPrefix = prChipRepoPrefix(label, props.showRepoPrefix);
  const presentation = props.statusOverride
    ? { chipState: "unknown" as const, hasFailingChecksStillRunning: false, isConflicting: false, isDraft: false }
    : resolvePrChipPresentation(pr, { withStatusPills: props.withStatusPills });
  const chipState = presentation.chipState;
  const status = props.statusOverride ?? prStatusLabel(pr);
  // Creating this element is not rendering it: it stays an inert object until
  // `show` hands it to the portal on hover/focus, so a sidebar full of chips
  // mounts exactly zero cards.
  // A supplied menu, or the standalone one given the chip's thread, can stop
  // a watch; a standalone menu without it only copies.
  const watchStopHint = Boolean(props.onOpenContextMenu || props.menuThread);
  const onDetach = props.onDetach;
  const merge = cardActions ? props.merge : undefined;
  // The dialog returns focus to the chip, which outlives the card.
  const forgeAutomationLink = useMemo(
    () => ({ onOpen: hideTooltip, returnFocus: contextMenuInvokerRef }),
    [hideTooltip],
  );
  // The merge control changes the card's height; placing it again keeps a
  // card near the window's bottom edge on screen.
  const relayoutCard = useCallback((keep?: TooltipKeep) => {
    updateTooltip(latestCardRef.current, keep ? { keep } : undefined);
  }, [updateTooltip]);
  const card = (
    <>
      <PrStatusCard
        pr={pr}
        withStatusPills={props.withStatusPills}
        branchDrift={props.branchDrift}
        watch={props.watch}
        watchStopHint={watchStopHint}
        stack={stack}
        stackThread={stackThread}
        {...(cardActions ? { forgeAutomationLink } : {})}
      />
      {cardActions ? (
        <PrCardActions
          pr={pr}
          merge={merge}
          {...(stack ? { stack } : {})}
          onDismiss={hideTooltip}
          onDetach={onDetach ? () => {
            // The detach warning returns focus to the chip, which outlives the card.
            contextMenuInvokerRef.current?.focus();
            hideTooltip();
            onDetach(pr);
          } : undefined}
          onLayoutChange={relayoutCard}
        />
      ) : null}
    </>
  );
  const latestCardRef = useRef(card);
  latestCardRef.current = card;
  const tooltipVisible = tooltipController.visible;

  // Status updates keep arriving while the pointer rests on a chip, so push
  // fresh numbers into an already-open card instead of freezing it at
  // hover-time values (same behavior the context-window card has).
  //
  // The guard is not optional: a React element is a new object on every render,
  // so feeding one straight into `update` would set state on every render that
  // very update caused. Compare the card's DATA and push only when it moved.
  // Tracking the key while hidden (rather than skipping the effect entirely)
  // is what keeps a hidden chip from pushing stale-keyed content on its next
  // hover — the delayed callback reads `latestCardRef` when it expires, while
  // immediate focus hands over the freshly built card directly.
  const cardKey = [
    pr.org,
    pr.repo,
    pr.number,
    pr.title,
    pr.headRefName,
    status,
    chipState,
    props.withStatusPills,
    pr.additions,
    pr.deletions,
    pr.changedFiles,
    pr.commitCount,
    pr.createdAt,
    pr.mergedAt,
    pr.closedAt,
    stack?.key,
    stack?.position,
    stack?.count,
    stack?.trunk,
    stack?.basePr?.number,
    stack?.basePr?.branch,
    stack?.basePr?.lifecycleState,
    stack?.basePr?.checkState,
    stack?.basePr?.mergeState,
    stack?.heldBy?.number,
    stack?.heldBy?.branch,
    stack?.heldBy?.reason,
    stack?.githubStack,
    stack?.openBelow?.join(","),
    props.branchDrift?.baseBranch,
    props.branchDrift?.behind,
    props.branchDrift?.ahead,
    props.branchDrift?.upstreamBranch,
    props.branchDrift?.upstreamBehind,
    props.watch?.ci?.runAttempt,
    props.watch?.ci?.notifyOn.join(","),
    Boolean(props.watch?.ci),
    Boolean(props.watch?.terminal),
    Boolean(props.watch?.autoFix),
    props.watch?.autoFixBlocked?.reason,
    props.watch?.autoFixBlocked?.reason === "handled_by_other_thread"
      ? props.watch.autoFixBlocked.threadTitle
      : undefined,
    watchStopHint,
    cardActions,
    Boolean(onDetach),
    // What the merge control offers.
    merge?.thread.backend,
    merge?.thread.threadId,
    merge?.thread.federationTarget?.scope === "remote" ? merge.thread.federationTarget.instanceId : undefined,
    Boolean(merge?.service),
    pr.url,
    pr.reviewState,
    pr.mergeState,
    pr.baseRefName,
    pr.checksStillRunning,
    pr.mergeQueue?.state,
    pr.mergeQueue?.kind,
    pr.allowedMergeMethods?.join(","),
    pr.viewerCanMerge,
    pr.labels?.join(","),
  ].join("|");
  // A fresh build observation or a canceled watch changes the resolved wait
  // object. The card renders that snapshot, including the time it was checked.
  const mergeBuildWatch = props.watch?.mergeBuild;
  const pushedCardRef = useRef<{ key: string; mergeBuildWatch: typeof mergeBuildWatch } | undefined>(undefined);
  useEffect(() => {
    const previous = pushedCardRef.current;
    const moved = previous?.key !== cardKey || previous.mergeBuildWatch !== mergeBuildWatch;
    pushedCardRef.current = { key: cardKey, mergeBuildWatch };
    if (!moved || !tooltipVisible) {
      return;
    }
    updateTooltip(latestCardRef.current);
  }, [cardKey, mergeBuildWatch, tooltipVisible, updateTooltip]);

  // The bridge tracks which sidebar card is up, so the card that shows next
  // closes this one.
  useEffect(() => {
    if (!cardActions) return;
    const bridgeCard = bridgeCardRef.current;
    if (tooltipVisible) {
      sidebarPrCardBridge.shown(bridgeCard);
    } else {
      sidebarPrCardBridge.hidden(bridgeCard);
    }
  }, [cardActions, tooltipVisible]);
  useEffect(() => {
    const bridgeCard = bridgeCardRef.current;
    return () => sidebarPrCardBridge.hidden(bridgeCard);
  }, []);
  const onCardOpenChange = props.onCardOpenChange;
  useEffect(() => {
    if (!cardActions || !tooltipVisible || !onCardOpenChange) return;
    onCardOpenChange(true);
    return () => onCardOpenChange(false);
  }, [cardActions, tooltipVisible, onCardOpenChange]);

  // `resolvePrChipPresentation` owns the draft / conflict / checks-running
  // rules, including the "defer to the sibling status pills" case, so the
  // composer's Tiptap-rendered chip reaches the same classes from the same
  // reading of the PR.
  const queueBadge = props.statusOverride ? undefined : resolvePrChipQueueBadge(pr);
  const className = ["pr-chip", ...prChipModifierClasses(presentation)].join(" ");

  // role="button" span (not a real <button>) so the chip is legal HTML
  // inside the row's main <button>. stopPropagation prevents the row's
  // "select thread" click from firing when the user is opening a PR.
  const handleActivate = (
    event: MouseEvent<HTMLSpanElement> | KeyboardEvent<HTMLSpanElement>,
  ): void => {
    event.preventDefault();
    event.stopPropagation();
    tooltipController.hide();
    event.currentTarget.blur();
    props.onOpen(pr.url);
  };
  const handleDetach = (
    event: MouseEvent<HTMLSpanElement> | KeyboardEvent<HTMLSpanElement>,
  ): void => {
    event.preventDefault();
    event.stopPropagation();
    props.onDetach?.(pr);
  };

  const separated = props.showStackTag && stack && stackThread && showsStackTag(stack, pr, stackThread);
  // The pointer shortcut stays inside the number on an ordinary chip.
  // A stacked chip gives the tag its own focus stop before the shortcut.
  const detach = props.onDetach && !props.hideDetachButton ? (
    <span
      aria-hidden="true"
      className="pr-chip__detach"
      title={`Detach ${pr.org}/${pr.repo}#${pr.number} from thread`}
      onClick={handleDetach}
    >
      <CloseIcon size={11} aria-hidden="true" />
    </span>
  ) : null;
  const draftBar = presentation.isDraft ? <PrChipDraftBar /> : null;

  const number = (
    <span
      ref={contextMenuInvokerRef}
      role="button"
      tabIndex={0}
      aria-haspopup="menu"
      aria-label={`Open ${pr.org}/${pr.repo}#${pr.number} (${status}) in browser${
        props.watch?.ci ? ", waiting for CI" : ""
      }`}
      // The card's numbers are a DESCRIPTION, not part of this control's
      // name — packing them into the label makes every chip in a sidebar
      // read like a paragraph. The portal sits outside this subtree, so
      // pointing at it by id is what makes the card audible at all.
      aria-describedby={tooltipVisible ? tooltipController.tooltipId : undefined}
      className={separated ? "pr-chip__trigger" : className}
      data-pr-chip=""
      // Opens its own card: the thread row's card waits while the pointer is here.
      data-hover-card-trigger=""
      data-pr-url={pr.url}
      draggable={false}
      // Focus moving onto the card's own buttons keeps it.
      onBlur={(event) => {
        const card = tooltipController.getElement();
        if (!card || !card.contains(event.relatedTarget as Node | null)) {
          tooltipController.hide();
        }
      }}
      onClick={handleActivate}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        window.getSelection()?.removeAllRanges();
        tooltipController.hide();
        const rect = event.currentTarget.getBoundingClientRect();
        const position = {
          x: event.clientX,
          y: event.clientY,
          anchorTop: rect.top,
        };
        if (props.onOpenContextMenu) {
          props.onOpenContextMenu(pr, position);
        } else {
          contextMenuInvokerRef.current = event.currentTarget;
          setContextMenuPosition(position);
        }
      }}
      onDragStart={(event) => event.preventDefault()}
      onFocus={(event) => tooltipController.show(event.currentTarget, card)}
      // The ✕ is pointer-only, so Delete is the keyboard's way to detach.
      aria-keyshortcuts={props.onDetach ? "Delete Backspace" : undefined}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          handleActivate(event);
        } else if (
          props.onDetach
          && (event.key === "Delete" || event.key === "Backspace")
          && !event.metaKey
          && !event.ctrlKey
          && !event.altKey
          && !event.shiftKey
        ) {
          tooltipController.hide();
          handleDetach(event);
        }
      }}
      onMouseEnter={(event) => {
        // The bridge decides how long this chip waits while another sidebar
        // card is up: crossing the chip on the way to that card never swaps.
        const wait = cardActions
          ? sidebarPrCardBridge.enterTrigger(bridgeCardRef.current, event.currentTarget, TOOLTIP_HOVER_DELAY_MS)
          : TOOLTIP_HOVER_DELAY_MS;
        if (wait === 0) {
          tooltipController.show(event.currentTarget, latestCardRef.current);
          return;
        }
        tooltipController.showAfterDelay(
          event.currentTarget,
          () => {
            if (cardActions) sidebarPrCardBridge.takeOver(bridgeCardRef.current);
            return latestCardRef.current;
          },
          wait,
        );
      }}
      onMouseLeave={(event) => {
        // Bridge to a card the pointer can reach; one drawn over the rows
        // closes as before, so it never blocks the next row. An inline
        // card's hover bridge fills the gap to the chip, so it is reachable.
        if (
          cardActions
          && tooltipVisible
          && (inlineCard || cardIsBesideSidebar(tooltipController.getElement(), event.currentTarget))
        ) {
          sidebarPrCardBridge.leaveTrigger(bridgeCardRef.current);
          return;
        }
        tooltipController.hide();
      }}
    >
      <PrChipFace
        label={label}
        repoPrefix={repoPrefix}
        pulse={!props.statusOverride && presentation.hasFailingChecksStillRunning}
        queueBadge={queueBadge}
        watchingCi={Boolean(props.watch?.ci)}
      />
      {separated ? null : detach}
      {separated ? null : draftBar}
    </span>
  );

  return (
    <>
      {separated ? (
        // The pill (number, stack tag, ✕) is one chip to the row: resting on
        // any part of it is not asking about the thread.
        <span className={`${className} pr-chip--stacked`} data-hover-card-trigger="">
          {number}
          <StackTag thread={stackThread} pr={pr} member={stack} onOpen={props.onOpen} />
          {detach}
          {draftBar}
        </span>
      ) : number}
      {tooltipController.tooltipNode}
      {contextMenuPosition && contextMenuInvokerRef.current ? (
        <PrChipContextMenu
          position={contextMenuPosition}
          pr={pr}
          onDetach={props.onDetach ? () => props.onDetach?.(pr) : undefined}
          returnFocusTo={contextMenuInvokerRef.current}
          thread={props.menuThread}
          onClose={() => setContextMenuPosition(undefined)}
        />
      ) : null}
    </>
  );
});

/**
 * What a PR chip shows about its PR: the status dot, the number with its
 * org/repo prefix, the merge queue badge, and the CI watch eye. Every chip
 * for one PR draws these through this component, the `+N PRs` list's row
 * chips included, so no surface can drop one of them while another shows
 * it. The draft bar is `PrChipDraftBar`; callers place it last, after a ✕.
 */
export function PrChipFace(props: {
  /** `prNumberLabel`'s text: `#12` or `org/repo#12`. */
  label: string;
  /** The `org/repo` part of `label`, or empty. */
  repoPrefix: string;
  /** Pulse the dot: checks failed and others still run. */
  pulse: boolean;
  queueBadge: PrChipQueueBadge | undefined;
  watchingCi: boolean;
  /** A stack layer row's node already draws the dot. */
  hideDot?: boolean;
}) {
  const { label, repoPrefix, queueBadge } = props;
  return (
    <>
      {props.hideDot ? null : (
        <span
          className="pr-chip__dot"
          aria-hidden="true"
          ref={props.pulse ? statusPulseRef : undefined}
        />
      )}
      <span className="pr-chip__label">
        {/* A long `org/repo` prefix ellipsizes; the number it names stays. */}
        {repoPrefix ? <span className="pr-chip__repo">{repoPrefix}</span> : null}
        {label.slice(repoPrefix.length)}
      </span>
      {queueBadge ? (
        // The chip's name already says it in words (`prStatusLabel`).
        <span
          aria-hidden="true"
          className={`pr-chip__queue pr-chip__queue--${queueBadge.state}`}
        >
          <MergeQueueIcon size={11} />
          {queueBadge.state === "removed"
            ? <CloseIcon size={9} />
            : queueBadge.position ?? null}
        </span>
      ) : null}
      {props.watchingCi ? (
        // Not a target: the chip is the control, and the card explains it.
        <span className="pr-chip__watch" aria-hidden="true">
          <EyeIcon size={12} />
        </span>
      ) : null}
    </>
  );
}

/** The draft marker under an open draft PR's chip (`PrChipPresentation.isDraft`). */
export function PrChipDraftBar() {
  return <span className="pr-chip__draft-bar" aria-hidden="true" />;
}

/** The `org/repo` part of a `prNumberLabel` label, or empty. */
export function prChipRepoPrefix(label: string, showRepoPrefix: boolean): string {
  return showRepoPrefix ? label.slice(0, label.lastIndexOf("#")) : "";
}
