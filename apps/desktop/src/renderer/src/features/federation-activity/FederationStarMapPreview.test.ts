import { describe, expect, it } from "vitest";
import { federationSkyPlace } from "./FederationStarMapPreview";

/** The sky's caption starts here (172px tall, 8px inset, ~24px caption). */
const CAPTION_TOP = 140;
/** A body is 20px tall and must stay outside a neighbour's 24px target circle. */
const MIN_ROW_GAP = 24;

describe("federationSkyPlace", () => {
  // Every count the sky can draw, so this is the whole space, not a sample.
  for (let count = 1; count <= 8; count += 1) {
    it(`keeps ${count} bodies on their flanks, apart, and clear of the caption`, () => {
      const places = Array.from({ length: count }, (_, index) => federationSkyPlace(index, count));
      for (const place of places) {
        // Names run outward, so a planet must sit on its own flank of the sun.
        expect(place.side === "right" ? place.x > 50 : place.x < 50).toBe(true);
        expect(place.y - 10).toBeGreaterThanOrEqual(0);
        expect(place.y + 10).toBeLessThanOrEqual(CAPTION_TOP);
      }
      for (const side of ["left", "right"] as const) {
        const rows = places.filter((place) => place.side === side).map((place) => place.y).sort((a, b) => a - b);
        rows.slice(1).forEach((y, index) => expect(y - rows[index]).toBeGreaterThanOrEqual(MIN_ROW_GAP));
      }
      // The right flank never holds fewer than the left, so one body sits on the right.
      const right = places.filter((place) => place.side === "right").length;
      expect(right - (count - right)).toBeGreaterThanOrEqual(0);
      expect(right - (count - right)).toBeLessThanOrEqual(1);
    });
  }
});
