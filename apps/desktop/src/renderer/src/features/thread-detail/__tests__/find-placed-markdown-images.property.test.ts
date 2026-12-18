import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { findPlacedMarkdownImageKeys, imagePartPlacementKey } from "../ThreadMarkdown";
import {
  markdownFor,
  materializedPart,
  PLACED,
  TOOL_IMAGE,
  type Placement,
} from "./markdown-placed-images-fixtures";

// The strip's first-render estimate of what the Markdown places. After the
// first render the strip follows what ThreadMarkdown registered;
// markdown-placed-images.property.test.tsx checks the rendered result.
describe("findPlacedMarkdownImageKeys", () => {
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
        const placed = findPlacedMarkdownImageKeys([markdownFor(placements)], parts);
        const expected = new Set(parts
          .filter((_, index) => PLACED.has(placements[index]))
          .map((part) => imagePartPlacementKey(part)));
        expect(placed).toEqual(expected);
      },
    ));
  });

  it("gives every part naming the same file one key, however its URL is spelled", () => {
    const upper = { type: "image" as const, url: "pwragent-image://file/a", sourceUrl: "file:///D:/work/a.png" };
    const lower = { type: "image" as const, url: "pwragent-image://file/b", sourceUrl: "file:///d:/work/a.png" };
    const placed = findPlacedMarkdownImageKeys(["![a](D:/work/a.png)"], [upper, lower]);
    expect(placed.size).toBe(1);
    expect(placed.has(imagePartPlacementKey(upper)!)).toBe(true);
    expect(placed.has(imagePartPlacementKey(lower)!)).toBe(true);
  });

  it.each([
    ["/work", "file:///work/images/a%20b.png"],
    ["D:\\work", "file:///D:/work/images/a%20b.png"],
    ["\\\\host\\share\\work", "file://host/share/work/images/a%20b.png"],
  ])("estimates relative placements against %s before the first render", (base, sourceUrl) => {
    const parts = [{ ...materializedPart(0), sourceUrl }, materializedPart(1)];
    const text = "![a](./tmp/../images/a%20b.png#L5)\n\n[link](.local/shot-1.png)";
    expect(findPlacedMarkdownImageKeys([text], parts, base)).toEqual(new Set([imagePartPlacementKey(parts[0])]));
  });

  it("finds nothing when no part has a source path", () => {
    expect(findPlacedMarkdownImageKeys(["![x](/work/x.png)"], [TOOL_IMAGE]).size).toBe(0);
  });
});
