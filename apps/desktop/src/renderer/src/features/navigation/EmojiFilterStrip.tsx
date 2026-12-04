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

/** Chips the strip shows before the rest fold behind "+N". */
export const EMOJI_FILTER_STRIP_LIMIT = 4;

export type EmojiFilterStripModel = {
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
 * Which chips sit in the strip. The most-used emoji come first, in the
 * owner's order, and that order never depends on the selection: the counts
 * are taken before the emoji filter, so a click never moves a chip from
 * under the pointer. An emoji the filter names always has a chip, even past
 * the limit or after its last thread lost it (as a 0), so an active filter
 * can always be seen and turned off.
 */
export function emojiFilterStripModel(
  facets: readonly NavigationReactionFacet[],
  filter: NavigationReactionFilter | undefined,
  limit = EMOJI_FILTER_STRIP_LIMIT,
): EmojiFilterStripModel {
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

/** Whether the strip has anything to offer: an emoji in the lens, or a filter to clear. */
export function emojiFilterStripVisible(
  facets: readonly NavigationReactionFacet[],
  filter: NavigationReactionFilter | undefined,
): boolean {
  return facets.length > 0 || isNavigationReactionFilterActive(filter);
}

/**
 * The emoji filter under the lens switch. Each chip is tri-state, like the
 * Star Map's: the first click shows only threads with that emoji, more
 * includes add with OR, the second click hides them instead, and the third
 * stops filtering on it. Clear drops every selection at once.
 */
export function EmojiFilterStrip(props: {
  facets: readonly NavigationReactionFacet[];
  filter: NavigationReactionFilter | undefined;
  onChange: (filter: NavigationReactionFilter | undefined) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const model = emojiFilterStripModel(props.facets, props.filter);
  const chips = expanded ? model.all : model.shown;
  const active = isNavigationReactionFilterActive(props.filter);
  return (
    <div className="emoji-filter" role="group" aria-label="Filter by emoji" data-testid="emoji-filter">
      {/* The chips wrap in their own column so Clear keeps its place on the
          first line instead of being the item that wraps. */}
      <div className="emoji-filter__chips">
        {chips.map((facet) => (
          <EmojiFilterChip
            key={navigationReactionKey(facet.emoji)}
            facet={facet}
            state={navigationReactionFilterState(props.filter, facet.emoji)}
            onCycle={() => props.onChange(cycleNavigationReactionFilter(props.filter, facet.emoji))}
          />
        ))}
        {model.folded.length ? (
          <button
            type="button"
            className="emoji-filter__chip emoji-filter__more"
            aria-expanded={expanded}
            aria-label={expanded ? "Show fewer emoji" : `Show ${model.folded.length} more emoji`}
            onClick={() => setExpanded((open) => !open)}
          >
            {expanded ? "Less" : `+${model.folded.length}`}
          </button>
        ) : null}
      </div>
      {active ? (
        <button type="button" className="emoji-filter__clear" onClick={() => props.onChange(undefined)}>
          Clear
        </button>
      ) : null}
    </div>
  );
}

function EmojiFilterChip(props: {
  facet: NavigationReactionFacet;
  state: NavigationReactionFilterState;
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
      className={`emoji-filter__chip emoji-filter__chip--${state}`}
      aria-label={label}
      data-emoji-filter-state={state}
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
