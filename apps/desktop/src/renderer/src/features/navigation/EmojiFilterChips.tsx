import { useState } from "react";
import type {
  NavigationReactionFacet,
  NavigationReactionFilter,
} from "@pwragent/shared/contracts/navigation";
import {
  cycleNavigationReactionFilter,
  isNavigationReactionFilterActive,
  navigationReactionFilterEmoji,
  navigationReactionFilterState,
  navigationReactionKey,
  type NavigationReactionFilterState,
} from "@pwragent/shared/navigation-reaction-filter";

/** Chips the card shows before the rest fold behind "+N". */
export const EMOJI_FILTER_CARD_LIMIT = 4;

export type EmojiFilterChipModel = {
  shown: NavigationReactionFacet[];
  folded: NavigationReactionFacet[];
  /**
   * Every chip, for the expanded strip: all facets in the owner's order, then
   * any selected emoji no thread carries. Selecting a folded emoji moves it
   * from `folded` to `shown`, so the expanded strip must not be built from
   * those two lists, or the clicked chip would jump left from under the
   * pointer.
   */
  all: NavigationReactionFacet[];
};

/**
 * Which chips sit on the card. The most-used emoji come first, in the
 * owner's order, and that order never depends on the selection: the counts
 * are taken before the emoji filter, so a click never moves a chip from
 * under the pointer. An emoji the filter names always has a chip, even past
 * the limit or after its last thread lost it (as a 0), so an active filter
 * can always be seen and turned off.
 */
export function emojiFilterChipModel(
  facets: readonly NavigationReactionFacet[],
  filter: NavigationReactionFilter | undefined,
  limit = EMOJI_FILTER_CARD_LIMIT,
): EmojiFilterChipModel {
  const shown = facets.slice(0, limit);
  const shownKeys = new Set(shown.map((facet) => navigationReactionKey(facet.emoji)));
  for (const emoji of navigationReactionFilterEmoji(filter)) {
    const key = navigationReactionKey(emoji);
    if (shownKeys.has(key)) continue;
    shownKeys.add(key);
    shown.push(facets.find((facet) => navigationReactionKey(facet.emoji) === key) ?? { emoji, count: 0 });
  }
  const facetKeys = new Set(facets.map((facet) => navigationReactionKey(facet.emoji)));
  return {
    shown,
    folded: facets.filter((facet) => !shownKeys.has(navigationReactionKey(facet.emoji))),
    all: [...facets, ...shown.filter((facet) => !facetKeys.has(navigationReactionKey(facet.emoji)))],
  };
}

/**
 * The Attention card's emoji chips. Each is tri-state, like the Star Map's:
 * the first click shows only threads with that emoji, more includes add with
 * OR, the second click hides them instead, and the third stops filtering on
 * it. Clear drops every selection at once.
 *
 * The card's controls stay out of the Tab order and keep focus on the tab
 * that opened it, as its scope rows do (`keepFocusOnTrigger` in
 * AttentionSignals): the strip over the list is the keyboard's way to change
 * or clear a selection. Unlike a scope row, a chip leaves the card open, so
 * the three-click cycle and several includes happen in one visit.
 */
export function EmojiFilterCardSection(props: {
  facets: readonly NavigationReactionFacet[];
  filter: NavigationReactionFilter | undefined;
  onChange: (filter: NavigationReactionFilter | undefined) => void;
  /** True in keyboard dialog mode so controls enter the Tab order. */
  interactive?: boolean;
  /** Show "any of" hint beside the section eyebrow (Directories card). */
  anyOfHint?: boolean;
}) {
  const active = isNavigationReactionFilterActive(props.filter);
  if (!props.facets.length && !active) return null;
  const inert = !props.interactive;
  return (
    <div className="attention-card__section emoji-filter-card" role="group" aria-label="Emoji: any of">
      <div className="emoji-filter-card__header">
        <span className="emoji-filter-card__label">
          Emoji
          {props.anyOfHint ? <span className="tri-filter-section__hint">any of</span> : null}
        </span>
        {active ? (
          <button
            type="button"
            tabIndex={inert ? -1 : undefined}
            className="emoji-filter__clear"
            onMouseDown={inert ? keepFocus : undefined}
            onClick={() => props.onChange(undefined)}
          >
            Clear
          </button>
        ) : null}
      </div>
      <EmojiFilterChips
        facets={props.facets}
        filter={props.filter}
        onChange={props.onChange}
        inert={inert}
      />
    </div>
  );
}

/**
 * The line over a filtered Attention list: the emoji it is filtered by, each
 * still a chip that cycles, and Clear. It exists only while a selection does,
 * as the scope strip does, and it is the keyboard's way to the filter, since
 * the card's chips stay out of the Tab order.
 */
export function EmojiFilterActiveStrip(props: {
  facets: readonly NavigationReactionFacet[];
  filter: NavigationReactionFilter | undefined;
  onChange: (filter: NavigationReactionFilter | undefined) => void;
}) {
  if (!isNavigationReactionFilterActive(props.filter)) return null;
  const counts = new Map(props.facets.map((facet) => [navigationReactionKey(facet.emoji), facet.count]));
  const selected = navigationReactionFilterEmoji(props.filter)
    .map((emoji) => ({ emoji, count: counts.get(navigationReactionKey(emoji)) ?? 0 }));
  return (
    <div className="emoji-filter-active" role="group" aria-label="Emoji filter" data-testid="emoji-filter">
      <div className="emoji-filter__chips">
        {selected.map((facet) => (
          <EmojiFilterChip
            key={navigationReactionKey(facet.emoji)}
            facet={facet}
            state={navigationReactionFilterState(props.filter, facet.emoji)}
            onCycle={() => props.onChange(cycleNavigationReactionFilter(props.filter, facet.emoji))}
          />
        ))}
      </div>
      <button type="button" className="emoji-filter__clear" onClick={() => props.onChange(undefined)}>
        Clear
      </button>
    </div>
  );
}

/** A press on a card control leaves focus on the tab that opened the card. */
function keepFocus(event: { preventDefault: () => void }): void {
  event.preventDefault();
}

function EmojiFilterChips(props: {
  facets: readonly NavigationReactionFacet[];
  filter: NavigationReactionFilter | undefined;
  onChange: (filter: NavigationReactionFilter | undefined) => void;
  inert?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const model = emojiFilterChipModel(props.facets, props.filter);
  const chips = expanded ? model.all : model.shown;
  return (
    <div className="emoji-filter__chips">
      {chips.map((facet) => (
        <EmojiFilterChip
          key={navigationReactionKey(facet.emoji)}
          facet={facet}
          state={navigationReactionFilterState(props.filter, facet.emoji)}
          inert={props.inert}
          onCycle={() => props.onChange(cycleNavigationReactionFilter(props.filter, facet.emoji))}
        />
      ))}
      {model.folded.length ? (
        <button
          type="button"
          tabIndex={props.inert ? -1 : undefined}
          className="emoji-filter__chip emoji-filter__more"
          aria-expanded={expanded}
          aria-label={expanded ? "Show fewer emoji" : `Show ${model.folded.length} more emoji`}
          onMouseDown={props.inert ? keepFocus : undefined}
          onClick={() => setExpanded((open) => !open)}
        >
          {expanded ? "Less" : `+${model.folded.length}`}
        </button>
      ) : null}
    </div>
  );
}

function EmojiFilterChip(props: {
  facet: NavigationReactionFacet;
  state: NavigationReactionFilterState;
  inert?: boolean;
  onCycle: () => void;
}) {
  const { facet, state } = props;
  const threads = `${facet.count} ${facet.count === 1 ? "thread" : "threads"}`;
  // Tri-state, so `aria-pressed` cannot describe it: an exclude is neither
  // pressed nor unpressed. The name carries the state and the next click.
  const label = `${facet.emoji}: ${threads}, ${
    state === "include" ? "showing only these" : state === "exclude" ? "hidden" : "not filtered"
  }. Click to ${
    state === "include" ? "hide these instead" : state === "exclude" ? "stop filtering on this" : "show only these"
  }.`;
  return (
    <button
      type="button"
      tabIndex={props.inert ? -1 : undefined}
      className={`emoji-filter__chip emoji-filter__chip--${state}`}
      aria-label={label}
      data-emoji-filter-state={state}
      onMouseDown={props.inert ? keepFocus : undefined}
      onClick={props.onCycle}
    >
      {state === "exclude" ? (
        <span className="emoji-filter__mark" aria-hidden="true">−</span>
      ) : null}
      <span className="emoji-filter__emoji" aria-hidden="true">{facet.emoji}</span>
      <span className="emoji-filter__count" aria-hidden="true">{facet.count}</span>
    </button>
  );
}
