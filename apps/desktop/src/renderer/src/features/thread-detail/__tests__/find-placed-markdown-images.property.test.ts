import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { findPlacedMarkdownImageParts } from "../ThreadMarkdown";
import {
  markdownFor,
  materializedPart,
  PLACED,
  TOOL_IMAGE,
  type Placement,
} from "./markdown-placed-images-fixtures";

// The image strip leaves out exactly these parts, and ThreadMarkdown renders
// them where they are written; markdown-placed-images.property.test.tsx checks
// the rendered result.
describe("findPlacedMarkdownImageParts", () => {
  it("finds exactly the parts written with image syntax outside code", () => {
    fc.assert(fc.property(
      fc.array(
        fc.constantFrom<Placement>("paragraph", "table", "list", "link", "code"),
        { minLength: 1, maxLength: 6 },
      ),
      fc.boolean(),
      (placements, withToolImage) => {
        const parts = placements.map((_, index) => materializedPart(index));
        if (withToolImage) parts.push(TOOL_IMAGE);
        const placed = findPlacedMarkdownImageParts([markdownFor(placements)], parts);
        const expected = new Set(parts.filter((_, index) => PLACED.has(placements[index])));
        expect(placed).toEqual(expected);
      },
    ));
  });

  it("finds nothing when no part has a source path", () => {
    expect(findPlacedMarkdownImageParts(["![x](/work/x.png)"], [TOOL_IMAGE]).size).toBe(0);
  });
});
