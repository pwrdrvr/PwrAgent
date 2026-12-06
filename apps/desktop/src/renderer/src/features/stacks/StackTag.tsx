import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, type KeyboardEvent, type MutableRefObject, type ReactNode, type RefObject } from "react";
import type { NavigationThreadSummary, PrSummary } from "@pwragent/shared/contracts/navigation";
import { compactStackMembership, type CompactStackMembership } from "@pwragent/shared/stacks/stack-status";
import { getDesktopApi } from "../../lib/desktop-api";
import { elementRect, sidebarPrCardBridge, type BridgedHoverCard } from "../../lib/hover-card-bridge";
import { useDismissableLayer } from "../../lib/useDismissableLayer";
import { TOOLTIP_HOVER_DELAY_MS, useViewportTooltip } from "../../lib/useViewportTooltip";
import type { PrChipWatch } from "../pr-watches/useThreadPrWatchIndicators";
import { PrCardActions, type PrCardMerge } from "../pr-status/PrCardActions";
import { PrStatusCard } from "../pr-status/PrStatusCard";
import type { PrBranchDrift } from "../pr-status/pr-branch-drift";
import { usePopoverRowCard, type PopoverRowCardControls } from "../pr-status/usePopoverRowCard";
import { StackBody, StackGlyph, StackHeading, StackNode, StackTrunk, useStackLayerRows } from "./StackBody";
import { prefetchSelectedStacks, readCachedStack, stackOwnerInstanceId } from "./stack-detail-cache";
import { StackRailContext } from "./stack-presentation";
import { describeStackLayerHealth, stackMembershipForPr } from "./stack-pr-data";
import { useSelectedStackDetails } from "./useSelectedStackDetails";

type StackTagProps = {
  thread: NavigationThreadSummary;
  pr: PrSummary;
  member: CompactStackMembership;
  onOpen: (url: string) => void;
  /** The chip's PR's watch and branch drift, for its layer's card. */
  watch?: PrChipWatch;
  branchDrift?: PrBranchDrift;
  /** A layer attached to this thread can merge and detach from its card, as its own chip's card can. */
  merge?: PrCardMerge;
  onDetach?: (pr: PrSummary) => void;
};

function StackPopover({
  thread, pr, member, onOpen, watch, branchDrift, merge, onDetach,
  close, focus, quietFocus, body, onResize, cardSurface,
}: StackTagProps & {
  onResize: () => void;
  close: () => void;
  focus: boolean;
  /** The popover was pinned by a click: the row it focuses shows no card. */
  quietFocus: boolean;
  body: RefObject<HTMLDivElement | null>;
  /** Where a layer's card is, so a press in it does not dismiss the popover. */
  cardSurface: MutableRefObject<(() => HTMLElement | null) | undefined>;
}) {
  const openRail = useContext(StackRailContext);
  const legacy = thread.stacks?.find(({ stack }) => stack.key === member.key)?.stack;
  // Any member of this stack that loaded it at the same revision supplies it.
  // An older copy draws at once while it is read again.
  const cached = legacy ? undefined : readCachedStack(stackOwnerInstanceId(thread), member);
  const details = useSelectedStackDetails({ thread, desktopApi: getDesktopApi(), enabled: !legacy && !cached?.fresh, allowLegacyLookup: false });
  // A settled read is the truth, including one that no longer has this stack.
  const stack = legacy ?? (details.stacks ? details.stacks.find(({ key }) => key === member.key) : cached?.value);
  const loading = !stack && !details.error && !details.stacks && Boolean(getDesktopApi()?.getNavigationSelectedDetail);
  // Read once per stack, thread and navigation snapshot: the open card is
  // drawn again when its PR changes, and hovering a layer reads nothing.
  const layerRows = useStackLayerRows(stack, thread);
  const layerPrs = useMemo(() => layerRows.flatMap(({ pr }) => pr ? [pr] : []), [layerRows]);
  const renderCard = useCallback((layerPr: PrSummary, card: PopoverRowCardControls) => {
    const attached = thread.prs?.some((candidate) => candidate.url === layerPr.url);
    const own = layerPr.url === pr.url;
    // A layer the thread does not hold has no membership of its own; the stack shown gives it one.
    const layerPosition = stack ? stack.layers.findIndex((layer) => layer.pullRequest?.number === layerPr.number) + 1 : 0;
    const layerMember = stackMembershipForPr(thread, layerPr)
      ?? (stack && layerPosition ? compactStackMembership(stack, layerPosition) : undefined);
    return (
      <>
        <PrStatusCard pr={layerPr} branchDrift={own ? branchDrift : undefined} watch={own ? watch : undefined}
          stack={layerMember} stackThread={thread} />
        <PrCardActions pr={layerPr} merge={attached ? merge : undefined} {...(layerMember ? { stack: layerMember } : {})}
          onDismiss={card.hide} onDetach={attached && onDetach ? () => onDetach(layerPr) : undefined}
          onLayoutChange={card.relayout} />
      </>
    );
  }, [thread, stack, pr.url, branchDrift, watch, merge, onDetach]);
  // The card renders inside the popover's React tree, so React's pointer
  // enter and leave already count it as part of the popover: crossing into
  // it does not leave the popover, and leaving both does.
  const rowCard = usePopoverRowCard({ popoverRef: body, livePrs: layerPrs, renderCard, className: "pr-status-card stack-popover__card" });
  cardSurface.current = rowCard.getElement;
  // The popover's own focus on a row shows no card after a click.
  const quiet = useRef(false);
  const quietFocusRef = useRef(quietFocus);
  quietFocusRef.current = quietFocus;
  const focusQuietly = useCallback((row: HTMLElement) => {
    quiet.current = quietFocusRef.current;
    row.focus();
    quiet.current = false;
  }, []);
  const rows = { ...rowCard, showRowCard: (...args: Parameters<typeof rowCard.showRowCard>) => {
    if (!quiet.current) rowCard.showRowCard(...args);
  } };

  useLayoutEffect(() => {
    if (!focus) return;
    // The portalled surface takes one layout pass before it is visible.
    const frame = requestAnimationFrame(() => {
      const surface = body.current;
      if (surface && !surface.contains(document.activeElement)) {
        focusQuietly(surface.querySelector<HTMLButtonElement>(".stack-display__open") ?? surface);
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [body, focus, focusQuietly]);

  // The details may arrive after the operator has moved on.
  useLayoutEffect(() => {
    const surface = body.current;
    const row = surface?.querySelector<HTMLButtonElement>(".stack-display__open");
    if (focus && stack && row && document.activeElement === surface) focusQuietly(row);
  }, [body, focus, stack, focusQuietly]);

  // Selected-detail IPC changes the body size independently of the portal.
  useLayoutEffect(() => {
    const surface = body.current;
    if (!surface || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(onResize);
    observer.observe(surface);
    return () => observer.disconnect();
  }, [body, onResize]);

  function moveBetweenRows(event: KeyboardEvent<HTMLDivElement>) {
    event.stopPropagation();
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = Array.from(body.current?.querySelectorAll<HTMLButtonElement>(".stack-display__open") ?? []);
    if (!rows.length) return;
    event.preventDefault();
    const current = rows.indexOf(document.activeElement as HTMLButtonElement);
    const index = current < 0 ? (event.key === "ArrowDown" ? 0 : rows.length - 1)
      : (current + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
    rows[index]?.focus();
  }

  return (
    <div ref={body} className="stack-popover__body" tabIndex={-1} onKeyDown={moveBetweenRows}
      onMouseMove={(event) => {
        // Moves on the card bubble here through React, but are not in the list.
        if (!rowCard.getElement()?.contains(event.target as Node)) {
          rowCard.trackPointer({ x: event.clientX, y: event.clientY });
        }
      }}
      onMouseLeave={rowCard.leaveList}>
      {stack ? <StackBody stack={stack} thread={thread} currentPr={pr} rowCard={rows} layerRows={layerRows}
        watchingCi={watch?.ci ? (layerPr) => layerPr.url === pr.url : undefined} onThreadOpen={close} onOpen={(url) => {
        close();
        onOpen(url);
      }} /> : <>
        <StackHeading count={member.count} trunk={member.trunk} inferred={member.inferred} />
        {loading ? <StackSkeleton member={member} /> : null}
        <div className={loading ? "stack-popover__loading" : "stack-popover__state"} role="status">
          {details.error ?? (loading ? "Loading stack…" : "Stack details unavailable")}
        </div>
      </>}
      <div className="stack-popover__foot">
        {openRail ? <button type="button" className="stack-popover__rail" onClick={() => {
          close();
          openRail(thread);
        }}>Show in PRs</button> : null}
        <span><kbd>↑↓</kbd> move · <kbd>↵</kbd> open PR</span>
      </div>
      {rowCard.node}
    </div>
  );
}

/** Hold the loaded list's rows in place so the popover does not grow when they arrive. */
function StackSkeleton({ member }: { member: StackTagProps["member"] }) {
  const rows = Math.min(member.count, 12);
  return (
    <ol className="stack-display__list" reversed aria-hidden="true">
      {Array.from({ length: rows }, (_, index) => {
        const position = member.count - index;
        return (
          <li key={position} className="stack-display__layer" data-placeholder=""
            data-current={position === member.position || undefined}>
            <StackNode />
            <div className="stack-display__text">
              <span className="stack-display__title"><span className="stack-display__skeleton" /></span>
              <span className="stack-display__status"><span className="stack-display__skeleton" /></span>
            </div>
            <div className="stack-display__position">{position}/{member.count}</div>
          </li>
        );
      })}
      {member.trunk ? <StackTrunk trunk={member.trunk} /> : null}
    </ol>
  );
}

export function StackTag(props: StackTagProps) {
  const { thread, pr, member, onOpen, onDetach } = props;
  const trigger = useRef<HTMLSpanElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const cardSurface = useRef<(() => HTMLElement | null) | undefined>(undefined);
  const getCardSurface = useCallback(() => cardSurface.current?.() ?? null, []);
  const pinned = useRef(false);
  const pinnedByKeyboard = useRef(false);
  const tooltip = useViewportTooltip({
    className: "stack-popover",
    interactive: {
      dialogLabel: `Stack for #${pr.number}`,
      bridge: true,
      getNestedSurface: getCardSurface,
      onPointerEnter: () => sidebarPrCardBridge.enterCard(bridge.current),
      onPointerLeave: () => {
        if (!pinned.current) sidebarPrCardBridge.leaveCard(bridge.current);
      },
    },
  });
  const { hide, update, visible } = tooltip;
  const bridge = useRef<BridgedHoverCard>({ hide, isPinned: () => pinned.current });
  bridge.current.hide = hide;
  bridge.current.getRect = () => elementRect(tooltip.getElement());
  const latest = useRef<ReactNode>(null);
  const relayout = useCallback(() => update(latest.current), [update]);
  const detach = useMemo(() => onDetach ? (layerPr: PrSummary) => {
    // The detach warning returns focus to the tag, which outlives the popover.
    trigger.current?.focus();
    hide();
    onDetach(layerPr);
  } : undefined, [onDetach, hide]);
  const popover = () => <StackPopover {...props} onDetach={detach} body={surface} close={hide}
    focus={pinned.current} quietFocus={!pinnedByKeyboard.current} onResize={relayout} cardSurface={cardSurface} />;
  latest.current = popover();

  useEffect(() => {
    if (visible) update(latest.current);
  }, [thread, pr, member, onOpen, props.watch, props.branchDrift, props.merge, detach, visible, update]);
  useEffect(() => {
    const card = bridge.current;
    if (visible) sidebarPrCardBridge.shown(card);
    else {
      pinned.current = false;
      sidebarPrCardBridge.hidden(card);
    }
    return () => sidebarPrCardBridge.hidden(card);
  }, [visible]);
  useDismissableLayer({ open: visible, onDismiss: hide, triggerRef: trigger, surfaceRef: surface, getPortaledSurface: getCardSurface });

  const { warnOnTag } = describeStackLayerHealth(member, pr);

  function activate(target: HTMLSpanElement, byKeyboard: boolean) {
    if (visible && pinned.current) {
      hide();
      return;
    }
    pinned.current = true;
    pinnedByKeyboard.current = byKeyboard;
    sidebarPrCardBridge.enterCard(bridge.current);
    latest.current = popover();
    tooltip.show(target, latest.current);
  }

  return (
    <>
      <span ref={trigger} className="pr-chip__stack" data-warning={warnOnTag || undefined} data-hover-card-trigger=""
        role="button" tabIndex={0} aria-label={`Stack position ${member.position} of ${member.count} for #${pr.number}`}
        aria-haspopup="dialog" aria-expanded={visible} aria-controls={visible ? tooltip.tooltipId : undefined}
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          activate(event.currentTarget, false);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          event.stopPropagation();
          activate(event.currentTarget, true);
        }}
        onMouseEnter={(event) => {
          if (pinned.current) return;
          // Read during the hover delay so the popover opens with its rows.
          if (!thread.stacks?.length && !readCachedStack(stackOwnerInstanceId(thread), member)?.fresh) {
            prefetchSelectedStacks(getDesktopApi()?.getNavigationSelectedDetail, thread);
          }
          const wait = sidebarPrCardBridge.enterTrigger(bridge.current, event.currentTarget, TOOLTIP_HOVER_DELAY_MS);
          if (wait === 0) {
            tooltip.show(event.currentTarget, latest.current);
          } else {
            tooltip.showAfterDelay(event.currentTarget, () => {
              sidebarPrCardBridge.takeOver(bridge.current);
              return latest.current;
            }, wait);
          }
        }}
        onMouseLeave={() => {
          if (pinned.current) return;
          if (visible) sidebarPrCardBridge.leaveTrigger(bridge.current);
          else hide();
        }}>
        <StackGlyph />{member.position}/{member.count}
      </span>
      {tooltip.tooltipNode}
    </>
  );
}
