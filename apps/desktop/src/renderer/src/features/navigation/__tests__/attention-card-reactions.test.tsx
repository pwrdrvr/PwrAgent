import { renderHook } from "@testing-library/react";
import { expect, it } from "vitest";
import type { NavigationReactionFacet } from "@pwragent/shared/contracts/navigation";
import { useAttentionHoverCard } from "../AttentionSignals";

// The card's emoji counts arrive as a fresh array with every index page, and
// that page is read again on each turn start, finish and unread change. An
// open card is rebuilt and pushed into its portal whenever its element
// changes, so equal counts must keep the element: only a real change may
// rebuild it.
function cardFor(facets: readonly NavigationReactionFacet[]) {
  return {
    activeLocal: 1, review: 2, title: "Attention", caption: "Threads in progress or waiting to be reviewed",
    reviewLabel: "To review", reactions: { facets, onChange: () => undefined },
  };
}

it("keeps the card element when a new page brings equal emoji counts", () => {
  const { result, rerender } = renderHook((facets: readonly NavigationReactionFacet[]) => useAttentionHoverCard(cardFor(facets)),
    { initialProps: [{ emoji: "👀", count: 3 }, { emoji: "🔥", count: 1 }] });
  const first = result.current.card;
  let rebuilds = 0;
  for (let page = 0; page < 10; page++) {
    rerender([{ emoji: "👀", count: 3 }, { emoji: "🔥", count: 1 }]);
    if (result.current.card !== first) rebuilds++;
  }
  expect(rebuilds).toBe(0);
  rerender([{ emoji: "👀", count: 4 }, { emoji: "🔥", count: 1 }]);
  expect(result.current.card).not.toBe(first);
});
