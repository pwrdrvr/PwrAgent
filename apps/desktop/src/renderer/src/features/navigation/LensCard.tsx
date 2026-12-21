import {
  useEffect,
  useRef,
  type FocusEvent as ReactFocusEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import type {
  NavigationReactionFacet,
  NavigationReactionFilter,
} from "@pwragent/shared/contracts/navigation";
import { type BridgedHoverCard, elementRect, sidebarPrCardBridge } from "../../lib/hover-card-bridge";
import { useViewportTooltip, type ViewportTooltip } from "../../lib/useViewportTooltip";
import { EmojiFilterCardSection } from "./EmojiFilterChips";

/**
 * How long the pointer rests on a lens tab before its card opens, when no
 * card is up. Five cards sit side by side under the lens switch, and a
 * pointer crossing the switch on its way to the list or the masthead would
 * otherwise open one card per tab it passes. Once a card is up, the next
 * tab's card waits only the bridge's swap rest (`HOVER_CARD_SWAP_REST_MS`):
 * longer than a pass over one tab takes, so sweeping the switch with a card
 * up swaps nothing, and short enough that moving to the next tab and
 * stopping reads as immediate. See `lens-card-hover.test.tsx`.
 */
export const LENS_CARD_HOVER_DELAY_MS = 300;

/** The emoji a lens's threads carry, as the card's tri-state chips. */
export type LensCardReactions = {
  facets: readonly NavigationReactionFacet[];
  filter?: NavigationReactionFilter;
  onChange: (filter: NavigationReactionFilter | undefined) => void;
};

/**
 * A press on one of the card's controls leaves focus where it was. Chromium
 * focuses a button on mousedown, and the card closes once a row is picked,
 * so focus moved into it would be dropped on <body> along with the card.
 */
export function keepFocusOnTrigger(event: { preventDefault: () => void }): void {
  event.preventDefault();
}

/**
 * The layout every lens tab's card shares: the lens's name, one line saying
 * what it lists, the lens's own rows (Attention's scopes, Drafts' count),
 * its Emoji section, and a closing line that opens the lens. The classes are
 * the Attention card's, which this layout grew out of; the Star Map's
 * Attention chip draws the same card.
 */
export function LensCardBody(props: {
  title: string;
  caption: string;
  /** The lens's own sections, between the caption and the emoji. */
  children?: ReactNode;
  /** Drawn only when some thread carries an emoji or a selection is active. */
  reactions?: LensCardReactions;
  /** Extra note shown between the Emoji section and the footer (e.g. offline/v1 peers). */
  note?: string;
  /** True in keyboard dialog mode so controls enter the Tab order. */
  interactive?: boolean;
  /** Show "any of" hint in the Emoji section header. */
  reactionsAnyOfHint?: boolean;
  footer?: string;
  /** Makes the footer a button: the way to the whole lens from its card. */
  onFooter?: () => void;
}) {
  const inert = !props.interactive;
  return (
    <>
      <div className="attention-card__eyebrow">{props.title}</div>
      <div className="attention-card__caption">{props.caption}</div>
      {props.children}
      {props.reactions ? (
        <EmojiFilterCardSection
          facets={props.reactions.facets}
          filter={props.reactions.filter}
          onChange={props.reactions.onChange}
          interactive={props.interactive}
          anyOfHint={props.reactionsAnyOfHint}
        />
      ) : null}
      {props.note ? (
        <div className="attention-card__footnote">{props.note}</div>
      ) : null}
      {props.footer && props.onFooter ? (
        <div className="attention-card__footer attention-card__footer--pick">
          <button
            type="button"
            tabIndex={inert ? -1 : undefined}
            className="attention-card__show-all"
            onMouseDown={inert ? keepFocusOnTrigger : undefined}
            onClick={props.onFooter}
          >
            {props.footer}
          </button>
        </div>
      ) : props.footer ? (
        <div className="attention-card__footer">{props.footer}</div>
      ) : null}
    </>
  );
}

/**
 * The emoji counts, kept as the same array while their values hold. They
 * arrive fresh with every index page, which is read again on each turn start,
 * finish and unread change; a new array would rebuild the card and push it
 * into an open portal on every one of those reads.
 */
export function useStableReactionFacets(
  facets: readonly NavigationReactionFacet[] | undefined,
): readonly NavigationReactionFacet[] | undefined {
  const ref = useRef(facets);
  const previous = ref.current;
  const same = previous === facets || (previous !== undefined && facets !== undefined
    && previous.length === facets.length
    && previous.every((facet, index) => facet.emoji === facets[index]!.emoji && facet.count === facets[index]!.count));
  if (!same) ref.current = facets;
  return same ? previous : facets;
}

/**
 * Pushes a rebuilt card into an open tooltip. The card is memoized on its
 * data, so a new element means the numbers moved, and only then is an open
 * card updated: feeding a fresh element in on every render would set state on
 * every render that very update caused.
 */
export function usePushOpenCard(tooltip: Pick<ViewportTooltip, "visible" | "update">, card: ReactNode): void {
  const pushedCardRef = useRef<ReactNode>(undefined);
  const tooltipVisible = tooltip.visible;
  const updateTooltip = tooltip.update;
  useEffect(() => {
    const moved = pushedCardRef.current !== card;
    pushedCardRef.current = card;
    if (!moved || !tooltipVisible) {
      return;
    }
    updateTooltip(card);
  }, [card, tooltipVisible, updateTooltip]);
}

/**
 * A lens card stays over the lens switch's row: under its own tab, slid back
 * inside the row at either end, and no wider than it.
 */
function lensCardBounds(target: HTMLElement): { left: number; right: number } | undefined {
  const row = target.closest(".sidebar__lens-row") ?? target.closest(".lens-switch");
  if (!row) return undefined;
  const rect = row.getBoundingClientRect();
  return { left: rect.left, right: rect.right };
}

/**
 * A lens tab's card, wired to the tab: the tooltip, the sidebar's hover-card
 * bridge, and the tab's pointer and focus handlers.
 *
 * Every lens card is enterable and shares the sidebar's bridge, so at most
 * one card (lens, project, thread or PR) is up at a time, and the pointer can
 * cross from a tab down to its card over the project index and thread rows,
 * which are card triggers on the same bridge. The first card waits
 * `LENS_CARD_HOVER_DELAY_MS`; with a card up, the bridge decides: the
 * visible card's own tab shows at once, another tab after the swap rest, or
 * after the full delay while the pointer heads for the visible card. Focus
 * opens the card at once: a keyboard user asked for it.
 */
export function useLensTabCard(card: ReactNode): {
  tooltip: ViewportTooltip;
  handlers: {
    onMouseEnter: (event: ReactMouseEvent<HTMLElement>) => void;
    onMouseLeave: (event: ReactMouseEvent<HTMLElement>) => void;
    onFocus: (event: ReactFocusEvent<HTMLElement>) => void;
    onBlur: () => void;
  };
} {
  const bridgeCardRef = useRef<BridgedHoverCard>({ hide: () => undefined });
  // Where the pointer is, for blur: focus leaving the tab does not close a
  // card the pointer is on, or one still waiting out its delay under it.
  const pointerOnTabRef = useRef(false);
  const pointerInCardRef = useRef(false);
  // The tab itself, so leaving the card can ask whether the keyboard holds it.
  const tabRef = useRef<HTMLElement | null>(null);
  const tooltip = useViewportTooltip({
    className: "attention-card lens-card",
    placement: "below",
    getHorizontalBounds: lensCardBounds,
    interactive: {
      onPointerEnter: () => {
        pointerInCardRef.current = true;
        sidebarPrCardBridge.enterCard(bridgeCardRef.current);
      },
      onPointerLeave: () => {
        pointerInCardRef.current = false;
        // As leaving the tab: the keyboard's card stays with its focus.
        if (tabRef.current?.matches(":focus-visible")) return;
        sidebarPrCardBridge.leaveCard(bridgeCardRef.current);
      },
      // The card opens over the project index and thread rows, which are
      // card triggers on the same bridge: crossing one on the way down
      // would close this card at once.
      bridge: true,
    },
  });
  const { getElement, hide, show, showAfterDelay, visible } = tooltip;
  bridgeCardRef.current.hide = hide;
  // Lets the bridge tell a pointer heading down to this card from one moving
  // on to the next tab.
  bridgeCardRef.current.getRect = () => elementRect(getElement());
  const cardRef = useRef(card);
  cardRef.current = card;
  usePushOpenCard(tooltip, card);
  useEffect(() => {
    const bridged = bridgeCardRef.current;
    if (visible) sidebarPrCardBridge.shown(bridged);
    else {
      sidebarPrCardBridge.hidden(bridged);
      // A closed card has no pointer in it.
      pointerInCardRef.current = false;
    }
  }, [visible]);
  useEffect(() => {
    const bridged = bridgeCardRef.current;
    return () => sidebarPrCardBridge.hidden(bridged);
  }, []);
  return {
    tooltip,
    handlers: {
      onMouseEnter: (event) => {
        pointerOnTabRef.current = true;
        const target = event.currentTarget;
        tabRef.current = target;
        const bridged = bridgeCardRef.current;
        const wait = sidebarPrCardBridge.enterTrigger(bridged, target, LENS_CARD_HOVER_DELAY_MS);
        if (wait === 0) {
          show(target, cardRef.current);
          return;
        }
        // The visible card (another tab's, or a row's) stays until this one
        // shows, and closes in the same update, so the two never paint
        // together and the switch never flashes empty between them.
        sidebarPrCardBridge.delaying(bridged);
        showAfterDelay(target, () => {
          sidebarPrCardBridge.takeOver(bridged);
          return cardRef.current;
        }, wait);
      },
      onMouseLeave: (event) => {
        pointerOnTabRef.current = false;
        // A card opened from the keyboard is the focused tab's: a pointer
        // passing over the tab does not close it. (A tab focused by a click
        // does not match :focus-visible, so it holds nothing open.)
        if (visible && event.currentTarget.matches(":focus-visible")) return;
        // The card opens right under the tab, so the pointer can always
        // reach it across the bridge without crossing another row.
        if (visible) {
          sidebarPrCardBridge.leaveTrigger(bridgeCardRef.current);
          return;
        }
        // Cancels a card still waiting out its delay.
        hide();
      },
      onFocus: (event) => {
        tabRef.current = event.currentTarget;
        show(event.currentTarget, cardRef.current);
        // A card still up in its leave grace now belongs to the focus: the
        // grace must not close it.
        sidebarPrCardBridge.keep(bridgeCardRef.current);
      },
      onBlur: () => {
        if (pointerOnTabRef.current || pointerInCardRef.current) return;
        hide();
      },
    },
  };
}
