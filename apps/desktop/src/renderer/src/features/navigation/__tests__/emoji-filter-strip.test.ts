import fc from "fast-check";
import { expect, it } from "vitest";
import type { NavigationReactionFacet } from "@pwragent/shared/contracts/navigation";
import { cycleNavigationReactionFilter } from "@pwragent/shared/navigation-reaction-filter";
import { emojiFilterStripModel, emojiFilterStripVisible } from "../EmojiFilterStrip";

const facets: NavigationReactionFacet[] = [
  { emoji: "👀", count: 5 }, { emoji: "🔥", count: 4 }, { emoji: "✅", count: 2 },
  { emoji: "🐛", count: 2 }, { emoji: "📌", count: 1 }, { emoji: "🧊", count: 1 },
];
const emoji = (list: readonly NavigationReactionFacet[]) => list.map((facet) => facet.emoji);

it("keeps the top chips in place, appends selected emoji past the limit, and folds the rest", () => {
  expect(emoji(emojiFilterStripModel(facets, undefined).shown)).toEqual(["👀", "🔥", "✅", "🐛"]);
  const model = emojiFilterStripModel(facets, { include: ["🧊"], exclude: ["🔥"] });
  expect(emoji(model.shown)).toEqual(["👀", "🔥", "✅", "🐛", "🧊"]);
  expect(emoji(model.folded)).toEqual(["📌"]);
});

it("keeps a chip, at 0, for a selected emoji no thread carries", () => {
  const model = emojiFilterStripModel(facets.slice(0, 2), { include: ["🦄"] });
  expect(model.shown.at(-1)).toEqual({ emoji: "🦄", count: 0 });
  expect(emojiFilterStripVisible([], { include: ["🦄"] })).toBe(true);
  expect(emojiFilterStripVisible([], undefined)).toBe(false);
});

it("never moves a chip that was already shown while the operator clicks through the strip", () => {
  // Counts come from before the emoji filter, so only the selection changes
  // between clicks. Every chip shown before a click keeps its slot after it.
  fc.assert(fc.property(fc.array(fc.constantFrom(...emoji(facets)), { maxLength: 12 }), (clicks) => {
    let filter = undefined as ReturnType<typeof cycleNavigationReactionFilter>;
    let shown = emoji(emojiFilterStripModel(facets, filter).shown);
    for (const clicked of clicks) {
      if (!shown.includes(clicked)) continue;
      filter = cycleNavigationReactionFilter(filter, clicked);
      const next = emoji(emojiFilterStripModel(facets, filter).shown);
      // The top four never move; an extra chip may leave once it is neutral.
      expect(next.slice(0, 4)).toEqual(shown.slice(0, 4));
      if (shown.indexOf(clicked) < 4) expect(next.indexOf(clicked)).toBe(shown.indexOf(clicked));
      shown = next;
    }
  }));
});

it("keeps every chip in its slot while the strip is expanded, folded emoji included", () => {
  // Shrunk case: expanded, click the 6th chip (🧊). Built from shown + folded,
  // 🧊 moved to 5th and 📌 took its slot, so the second click hit 📌.
  fc.assert(fc.property(fc.array(fc.constantFrom(...emoji(facets)), { maxLength: 12 }), (clicks) => {
    let filter = undefined as ReturnType<typeof cycleNavigationReactionFilter>;
    for (const clicked of clicks) {
      filter = cycleNavigationReactionFilter(filter, clicked);
      expect(emoji(emojiFilterStripModel(facets, filter).all)).toEqual(emoji(facets));
    }
  }));
  expect(emoji(emojiFilterStripModel(facets, { include: ["🧊"] }).all)).toEqual(emoji(facets));
  expect(emoji(emojiFilterStripModel(facets, { include: ["🦄"] }).all)).toEqual([...emoji(facets), "🦄"]);
});
