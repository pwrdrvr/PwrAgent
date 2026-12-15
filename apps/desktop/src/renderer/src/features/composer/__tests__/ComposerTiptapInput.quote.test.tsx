import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { createRef, useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { ComposerTiptapInput } from "../ComposerTiptapInput";
import type { ComposerInputHandle } from "../ComposerInputTypes";
import { appendQuoteToDraft, formatQuoteBlock } from "../../thread-detail/transcript-quote";

afterEach(() => {
  cleanup();
});

function renderComposer(initial: string, markdownConversion: boolean) {
  const input = createRef<ComposerInputHandle>();
  const values: string[] = [];
  function Harness() {
    const [value, setValue] = useState(initial);
    return (
      <ComposerTiptapInput
        ref={input}
        id="reply"
        label="Reply"
        markdownConversion={markdownConversion}
        onChange={(next) => {
          values.push(next);
          setValue(next);
        }}
        placeholder="Ask anything"
        skillTokens={[]}
        value={value}
      />
    );
  }
  render(<Harness />);
  return { input, values };
}

const QUOTES = {
  prose: formatQuoteBlock("The server resets the connection.\n\nSo `error` fires first."),
  code: formatQuoteBlock("```ts\nsocket.on(\"error\", retry);\n\nretry();\n```"),
  list: formatQuoteBlock("- Treat ECONNRESET like a close.\n- Drive the backoff from the clock."),
};

describe.each([
  ["Markdown", true],
  ["plain text", false],
])("appendQuote in a %s draft", (_mode, markdownConversion) => {
  it.each([
    ["an empty draft", ""],
    ["a draft with text", "Thanks. One more thing:"],
    ["a draft ending in blank lines", "First line\nsecond line\n\n"],
  ])("adds each quote kind below %s and leaves the caret under it", async (_draftKind, draft) => {
    for (const quote of Object.values(QUOTES)) {
      cleanup();
      const { input } = renderComposer(draft, markdownConversion);
      const editor = await screen.findByRole("textbox", { name: "Reply" });
      let appended = false;
      act(() => {
        appended = input.current!.appendQuote(quote);
      });
      expect(appended).toBe(true);
      const value = input.current!.value;
      // The draft is kept as written, then blank lines only, then the quote.
      // A blank quote line may serialize as `> `; Markdown reads both alike.
      const lines = (text: string) => text.replace(/\s+$/u, "").split("\n").map((line) => line.trimEnd());
      const got = lines(value);
      const head = draft.trim() ? lines(draft) : [];
      const quoteLines = lines(quote);
      expect(got.slice(0, head.length)).toEqual(head);
      expect(got.slice(-quoteLines.length)).toEqual(quoteLines);
      const gap = got.slice(head.length, got.length - quoteLines.length);
      expect(gap.every((line) => line === "")).toBe(true);
      // One blank line, plus any the draft already ended with, which a
      // plain-text draft keeps as its own text.
      const ownTrailingBlankLines = markdownConversion ? 0 : (/\n*$/u.exec(draft)?.[0].length ?? 0);
      expect(gap.length).toBe(head.length > 0 ? 1 + ownTrailingBlankLines : 0);
      if (draft === draft.trimEnd()) expect(got).toEqual(lines(appendQuoteToDraft(draft, quote)));
      // The caret sits after the quote, not inside it.
      expect(input.current!.selectionStart).toBeGreaterThanOrEqual(value.replace(/\s+$/u, "").length);
      expect(editor).toHaveFocus();
      if (markdownConversion) {
        expect(editor.querySelector("blockquote")).not.toBeNull();
        const blocks = Array.from(editor.children);
        expect(blocks.at(-1)?.tagName).toBe("P");
        expect(blocks.at(-1)).toHaveTextContent("");
        if (quote === QUOTES.code) expect(editor.querySelector("blockquote pre")).not.toBeNull();
      }
    }
  });
});

it("refuses a blank quote and leaves the draft alone", async () => {
  const { input, values } = renderComposer("Keep me", true);
  await screen.findByRole("textbox", { name: "Reply" });
  let appended = true;
  act(() => {
    appended = input.current!.appendQuote("  ");
  });
  expect(appended).toBe(false);
  expect(values).toEqual([]);
  expect(input.current!.value).toBe("Keep me");
});
