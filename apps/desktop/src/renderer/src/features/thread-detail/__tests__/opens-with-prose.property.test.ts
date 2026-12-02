import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  opensWithProse,
  splitMarkdownTableBlocksFromLines,
} from "../TranscriptMessage";

// The rule: a continuing assistant message hides its label only when its
// first block is prose, so the floating header never covers a table's or a
// code block's controls. The oracle parses the whole message, as the label
// check did before it was bounded to the opening lines.
function oracle(text: string): boolean {
  const lines = text.split("\n");
  const firstLine = lines.find((line) => line.trim() !== "")?.trimStart() ?? "";
  if (firstLine.startsWith("```") || firstLine.startsWith("~~~")) {
    return false;
  }
  return splitMarkdownTableBlocksFromLines(lines)
    .find((block) => !block.onlyReferenceDefinitions)?.type !== "table";
}

function opens(text: string): boolean {
  return opensWithProse({ type: "text", part: { type: "text", text } });
}

const LINES = [
  "", "   ", "Prose line.", "# Heading", "## Heading", "#", "    # Indented",
  "---", "***", "- - -", "[ref]: https://example.com", "   [r]: y", "[no]:",
  "```", "~~~", "    ```", "  ```ts", "| a | b |", "|---|---|", "| --- | :-: |",
  "a | b", "-|-", "| 1 | 2 |", "| a | b | c | d |", "|-|-|-|-|", "| x |", "# a | b",
];

const message = fc.array(fc.constantFrom(...LINES), { maxLength: 10 })
  .map((lines) => lines.join("\n"));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("opensWithProse", () => {
  it("agrees with the first block of a full parse", () => {
    fc.assert(fc.property(message, (text) => {
      expect(opens(text), JSON.stringify(text)).toBe(oracle(text));
    }));
  });

  it.each([
    ["a heading above a table", "# Results\n\n---\n| a | b |\n|---|---|", false],
    ["reference definitions above a table", "[a]: https://example.com\n| a | b |\n|---|---|", false],
    ["a thematic break above a table", "---\n| a | b |\n|---|---|", true],
    ["a heading after a reference definition", "[a]: https://example.com\n# Results\n| a | b |\n|-|-|", false],
    ["a reference definition after a heading", "# Results\n[a]: https://example.com\n| a | b |\n|-|-|", true],
    ["a fence after a heading", "# Results\n```\n| a | b |\n|-|-|\n```", true],
    ["an indented fence", "    ```\ncode\n```", false],
  ])("handles %s", (_name, text, prose) => {
    expect(opens(text)).toBe(prose);
    expect(oracle(text)).toBe(prose);
  });

  // A streaming message re-renders on every delta, so a check that parsed
  // the whole text made the stream quadratic in its length.
  it("reads the same number of lines at any message length", () => {
    const linesRead = (count: number) => {
      const text = "Prose line.\n".repeat(count);
      const trim = vi.spyOn(String.prototype, "trim");
      opens(text);
      const calls = trim.mock.calls.length;
      trim.mockRestore();
      return calls;
    };
    expect(linesRead(4_000)).toBe(linesRead(1_000));
  });
});
