import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import fc from "fast-check";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ComposerTiptapInput } from "../ComposerTiptapInput";
import type { ComposerInputHandle } from "../ComposerInputTypes";
import { appendQuoteToDraft, formatQuoteBlock } from "../../thread-detail/transcript-quote";

afterEach(() => {
  cleanup();
});

// An operator often quotes several passages in a row before writing. Each
// quote goes below everything before it with one blank line between, so the
// draft reads as appendQuoteToDraft folded over the quotes, in both modes.

const QUOTES = [
  formatQuoteBlock("The server resets the connection."),
  formatQuoteBlock("- Treat ECONNRESET like a close.\n- Drive the backoff from the clock."),
  formatQuoteBlock("```ts\nretry();\n```"),
];

type Scenario = [markdown: boolean, draft: string, quotes: number[]];
const scenario: fc.Arbitrary<Scenario> = fc.tuple(
  fc.boolean(),
  fc.constantFrom("", "Thanks. One more thing:"),
  fc.array(fc.integer({ min: 0, max: QUOTES.length - 1 }), { minLength: 1, maxLength: 3, size: "max" }),
);

function lines(text: string): string[] {
  return text.replace(/\s+$/u, "").split("\n").map((line) => line.trimEnd());
}

async function replay([markdown, draft, quotes]: Scenario): Promise<void> {
  const input = createRef<ComposerInputHandle>();
  function Harness() {
    const [value, setValue] = useState(draft);
    return (
      <ComposerTiptapInput
        ref={input}
        id="reply"
        label="Reply"
        markdownConversion={markdown}
        onChange={setValue}
        placeholder="Ask anything"
        skillTokens={[]}
        value={value}
      />
    );
  }
  render(<Harness />);
  try {
    await screen.findByRole("textbox", { name: "Reply" });
    let expected = draft;
    for (const index of quotes) {
      act(() => {
        expect(input.current!.appendQuote(QUOTES[index])).toBe(true);
      });
      expected = appendQuoteToDraft(expected, QUOTES[index]);
    }
    const value = input.current!.value;
    expect({ markdown, draft, quotes, lines: lines(value) }).toEqual({
      markdown, draft, quotes, lines: lines(expected),
    });
    expect(input.current!.selectionStart).toBeGreaterThanOrEqual(value.replace(/\s+$/u, "").length);
  } finally {
    cleanup();
  }
}

describe("appendQuote over several quotes", () => {
  // Shrunk counterexample: a second quote in a Markdown draft landed after the
  // empty line the first left for the caret, so two blank lines separated them.
  it("keeps one blank line between two quotes in a Markdown draft", async () => {
    await replay([true, "", [0, 0]]);
  });

  it("reads as the quotes appended in order", async () => {
    await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
  });
});
