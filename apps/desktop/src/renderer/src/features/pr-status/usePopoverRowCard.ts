import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import {
  type AimPoint,
  POINTER_AIM_SETTLE_MS,
  POINTER_AIM_TRAIL,
  pointerAimsAtRect,
} from "../../lib/pointer-aim";
import { useHoverTransitionGrace } from "../../lib/useHoverTransitionGrace";
import { useViewportTooltip, type TooltipKeep } from "../../lib/useViewportTooltip";

export type PopoverRowCardControls = {
  hide: () => void;
  relayout: (keep?: TooltipKeep) => void;
};

/**
 * The PR card a popover list's rows open beside the list: the `+N PRs`
 * list's and the stack popover's. Each row is one PR, with its chip; resting
 * on the row, or focusing it, shows that PR's card, as resting on the chip
 * does anywhere else.
 *
 * The list is itself a hover surface, so its rows cannot use the sidebar's
 * card bridge, which keeps one card up at a time: the row's card would close
 * the list. The card opens beside the list instead, and the pointer can
 * cross into it. A row the pointer crosses while heading for the open card
 * takes the card only once the pointer stops or turns away.
 */
export function usePopoverRowCard({ popoverRef, livePrs, renderCard, onCardEnter, onCardLeave, className = "pr-status-card" }: {
  /** The list the card opens beside. */
  popoverRef: RefObject<HTMLElement | null>;
  /** The list's PRs now, so a status update reaches an open card. */
  livePrs: readonly PrSummary[];
  /** Keep its identity stable for unchanged data: an open card is drawn again when it changes. */
  renderCard: (pr: PrSummary, controls: PopoverRowCardControls) => ReactNode;
  /** The pointer reached the card. The list it came from stays. */
  onCardEnter?: () => void;
  /** The pointer left the card, which now closes after the hover grace. */
  onCardLeave?: () => void;
  /** The card's classes. A list on a higher layer than `.pr-status-card` lifts its card above itself. */
  className?: string;
}) {
  const { cancelHoverDismiss: holdCard, dismissAfterGrace: releaseCard } =
    useHoverTransitionGrace(() => hide());
  // Where the pointer has been in the list, and a row it crossed while
  // heading for the open card: that row takes the card only once the
  // pointer stops or turns away.
  const pointerTrailRef = useRef<AimPoint[]>([]);
  const crossedRowRef = useRef<{ pr: PrSummary; row: HTMLElement } | undefined>(undefined);
  const aimTimerRef = useRef<number | null>(null);
  const forgetCrossedRow = useCallback((): void => {
    if (aimTimerRef.current !== null) {
      window.clearTimeout(aimTimerRef.current);
      aimTimerRef.current = null;
    }
    crossedRowRef.current = undefined;
  }, []);
  const {
    show,
    showAfterDelay,
    hide,
    update,
    visible,
    tooltipId,
    tooltipNode,
    getElement,
  } = useViewportTooltip({
    className,
    placement: "beside",
    getAnchorRect: (target) =>
      popoverRef.current?.getBoundingClientRect() ?? target.getBoundingClientRect(),
    interactive: {
      bridge: true,
      onPointerEnter: () => {
        forgetCrossedRow();
        holdCard();
        onCardEnter?.();
      },
      onPointerLeave: () => {
        releaseCard();
        onCardLeave?.();
      },
    },
  });
  const [cardUrl, setCardUrl] = useState<string>();
  const latestCardRef = useRef<ReactNode>(null);
  const relayout = useCallback(
    (keep?: TooltipKeep) => update(latestCardRef.current, keep ? { keep } : undefined),
    [update],
  );
  const controls = useMemo(() => ({ hide, relayout }), [hide, relayout]);
  // Read from the live list, so a status update reaches an open card.
  const cardPr = livePrs.find((pr) => pr.url === cardUrl);

  useEffect(() => {
    if (!visible) return;
    if (!cardPr) {
      hide();
      return;
    }
    latestCardRef.current = renderCard(cardPr, controls);
    update(latestCardRef.current);
  }, [visible, cardPr, renderCard, controls, hide, update]);

  useEffect(() => forgetCrossedRow, [forgetCrossedRow]);

  // The first hover waits; moving between visible cards and focus show at once.
  const showRowCard = (pr: PrSummary, row: HTMLElement, immediate: boolean): void => {
    forgetCrossedRow();
    holdCard();
    setCardUrl(pr.url);
    const content = renderCard(pr, controls);
    latestCardRef.current = content;
    if (immediate || visible) {
      show(row, content);
    } else {
      showAfterDelay(row, content);
    }
  };

  // Measured from the oldest recent sample, so one jittery move does not
  // decide it.
  const aimsAtCard = (point: AimPoint): boolean => {
    const from = pointerTrailRef.current[0];
    const card = getElement()?.getBoundingClientRect();
    return Boolean(from && card && card.width > 0 && pointerAimsAtRect(from, point, card));
  };
  const settleCrossedRow = (): void => {
    const crossed = crossedRowRef.current;
    forgetCrossedRow();
    if (crossed?.row.isConnected) showRowCard(crossed.pr, crossed.row, true);
  };
  const waitForPointerToSettle = (): void => {
    if (aimTimerRef.current !== null) window.clearTimeout(aimTimerRef.current);
    aimTimerRef.current = window.setTimeout(settleCrossedRow, POINTER_AIM_SETTLE_MS);
  };

  /** Closes the card and forgets the pointer, as the list closes. */
  const reset = useCallback((): void => {
    holdCard();
    forgetCrossedRow();
    pointerTrailRef.current = [];
    hide();
  }, [forgetCrossedRow, hide, holdCard]);

  return {
    /** The card's portal, for the list's owner to render. */
    node: tooltipNode,
    getElement,
    hide,
    reset,
    releaseCard,
    forgetCrossedRow,
    showRowCard,
    /** The row's `aria-describedby`, while its card is up. */
    describedBy: (url: string): string | undefined =>
      cardUrl === url && visible ? tooltipId : undefined,
    enterRow: (pr: PrSummary, row: HTMLElement, point: AimPoint): void => {
      if (visible && cardUrl !== pr.url && aimsAtCard(point)) {
        crossedRowRef.current = { pr, row };
        waitForPointerToSettle();
        return;
      }
      showRowCard(pr, row, false);
    },
    /** Only a row the pointer is still on can take the card. */
    leaveRow: (row: HTMLElement): void => {
      if (crossedRowRef.current?.row === row) forgetCrossedRow();
    },
    /** Focus leaving a row closes its card, unless it moved onto the card. */
    blurRow: (next: EventTarget | null): void => {
      if (!getElement()?.contains(next as Node | null)) hide();
    },
    trackPointer: (point: AimPoint): void => {
      if (crossedRowRef.current) {
        if (aimsAtCard(point)) waitForPointerToSettle();
        else settleCrossedRow();
      }
      const trail = pointerTrailRef.current;
      trail.push(point);
      if (trail.length > POINTER_AIM_TRAIL) trail.shift();
    },
    /**
     * The pointer left the list. Out of the list, a crossed row is behind the
     * pointer, and where the pointer was says nothing about how it comes
     * back. A card beside the list keeps its grace, so the pointer can reach
     * it; one over the list closes.
     */
    leaveList: (): void => {
      forgetCrossedRow();
      pointerTrailRef.current = [];
      const card = getElement()?.getBoundingClientRect();
      const popover = popoverRef.current?.getBoundingClientRect();
      if (card?.width && card.height && popover && (
        card.left >= popover.right || card.right <= popover.left
        || card.top >= popover.bottom || card.bottom <= popover.top
      )) {
        releaseCard();
        return;
      }
      hide();
    },
  };
}

export type PopoverRowCard = ReturnType<typeof usePopoverRowCard>;
