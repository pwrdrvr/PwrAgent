import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QUOTE_POPOVER_SCROLL_SETTLE_MS, TranscriptQuotePopover } from "../TranscriptQuotePopover";
import { formatQuoteBlock, quotableAnswerForRange, selectionToQuoteMarkdown } from "../transcript-quote";

const LINE = { top: 300, bottom: 320, left: 120, right: 360, width: 240, height: 20, x: 120, y: 300 };

beforeEach(() => {
  // jsdom lays nothing out: give every selection one line, and the pane a box.
  Range.prototype.getClientRects = function getClientRects() {
    return [LINE] as unknown as DOMRectList;
  };
});

afterEach(() => {
  cleanup();
  document.getSelection()?.removeAllRanges();
  vi.useRealTimers();
});

function Transcript(props: { onQuote: (quote: string) => void }) {
  const paneRef = useRef<HTMLDivElement>(null);
  return (
    <>
      <div ref={paneRef} className="transcript-list__items" data-testid="pane" tabIndex={0}>
        <article className="transcript-message transcript-message--user">
          <div className="transcript-message__text">
            <p data-testid="user">Why does the reconnect test fail on Windows?</p>
          </div>
        </article>
        <article className="transcript-message transcript-message--assistant">
          <div className="transcript-message__text" data-testid="answer">
            <div className="thread-markdown transcript-message__text-block">
              <p data-testid="first">The server resets the connection, so <code>error</code> fires first.</p>
              <ul>
                <li>Treat ECONNRESET like a close.</li>
                <li>Drive the backoff from the injected clock.</li>
              </ul>
              <pre>
                <code className="language-ts" data-testid="code">{"socket.on(\"error\", retry);\nretry();"}</code>
              </pre>
              <p data-testid="last">It passed 500 runs.</p>
            </div>
          </div>
        </article>
        <article className="transcript-message transcript-message--assistant">
          <div className="transcript-message__text">
            <p data-testid="second-answer">The cap still holds.</p>
          </div>
        </article>
      </div>
      <form className="composer"><textarea aria-label="Message" /></form>
      <PopoverHost paneRef={paneRef} onQuote={props.onQuote} />
    </>
  );
}

function PopoverHost(props: { paneRef: React.RefObject<HTMLDivElement | null>; onQuote: (quote: string) => void }) {
  return <TranscriptQuotePopover scrollContainerRef={props.paneRef} onQuote={props.onQuote} />;
}

function setup() {
  const onQuote = vi.fn();
  render(<Transcript onQuote={onQuote} />);
  const pane = screen.getByTestId("pane");
  pane.getBoundingClientRect = () => ({
    top: 0, bottom: 700, left: 0, right: 800, width: 800, height: 700, x: 0, y: 0, toJSON: () => ({}),
  });
  const popover = document.querySelector<HTMLElement>(".transcript-quote-popover")!;
  return { onQuote, pane, popover };
}

function selectBetween(start: Node, startOffset: number, end: Node, endOffset: number): Range {
  const range = document.createRange();
  range.setStart(start, startOffset);
  range.setEnd(end, endOffset);
  const selection = document.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  return range;
}

async function nextFrame() {
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });
}

/** A pointer drag that ends with `select` applied, as a mouse selection does. */
async function dragSelect(pane: HTMLElement, select: () => void) {
  fireEvent.pointerDown(pane, { button: 0 });
  select();
  document.dispatchEvent(new Event("selectionchange"));
  fireEvent.pointerUp(document);
  await nextFrame();
}

function textOf(testId: string): Text {
  const walker = document.createTreeWalker(screen.getByTestId(testId), NodeFilter.SHOW_TEXT);
  return walker.nextNode() as Text;
}

describe("TranscriptQuotePopover", () => {
  it("opens above a selection in an answer and quotes it into the draft", async () => {
    const { onQuote, pane, popover } = setup();
    expect(popover).toHaveAttribute("data-open", "false");
    await dragSelect(pane, () => selectBetween(textOf("first"), 4, textOf("first"), 25));
    expect(popover).toHaveAttribute("data-open", "true");
    expect(popover).toHaveAttribute("data-side", "above");
    // Centred over the line, 8px above it.
    expect(popover.style.top).toBe(`${LINE.top - 8 - popover.offsetHeight}px`);

    const button = screen.getByRole("button", { name: "Quote in composer" });
    // Pressing it must not drop the selection before the click reads it.
    expect(fireEvent.pointerDown(button)).toBe(false);
    fireEvent.click(button);
    expect(onQuote).toHaveBeenCalledWith("> server resets the con");
    expect(document.getSelection()!.isCollapsed).toBe(true);
    expect(popover).toHaveAttribute("data-open", "false");
  });

  it("quotes a passage across paragraphs, a list and a code block as Markdown", async () => {
    const { onQuote, pane } = setup();
    await dragSelect(pane, () => selectBetween(textOf("first"), 0, textOf("last"), 9));
    fireEvent.click(screen.getByRole("button", { name: "Quote in composer" }));
    expect(onQuote).toHaveBeenCalledWith([
      "> The server resets the connection, so `error` fires first.",
      ">",
      "> - Treat ECONNRESET like a close.",
      "> - Drive the backoff from the injected clock.",
      ">",
      "> ```ts",
      "> socket.on(\"error\", retry);",
      "> retry();",
      "> ```",
      ">",
      "> It passed",
    ].join("\n"));
  });

  it("clamps a triple-click that ends at the start of the next message to the answer", async () => {
    const { onQuote, pane, popover } = setup();
    await dragSelect(pane, () => selectBetween(textOf("last"), 0, textOf("second-answer"), 0));
    expect(popover).toHaveAttribute("data-open", "true");
    fireEvent.click(screen.getByRole("button", { name: "Quote in composer" }));
    expect(onQuote).toHaveBeenCalledWith("> It passed 500 runs.");
  });

  it("offers nothing for a selection that leaves its answer", async () => {
    const { pane, popover } = setup();
    await dragSelect(pane, () => selectBetween(textOf("user"), 0, textOf("first"), 10));
    expect(popover).toHaveAttribute("data-open", "false");
    await dragSelect(pane, () => selectBetween(textOf("last"), 0, textOf("second-answer"), 5));
    expect(popover).toHaveAttribute("data-open", "false");
    await dragSelect(pane, () => selectBetween(textOf("user"), 0, textOf("user"), 8));
    expect(popover).toHaveAttribute("data-open", "false");
  });

  it("closes when the selection collapses, and while a drag is under way", async () => {
    const { pane, popover } = setup();
    await dragSelect(pane, () => selectBetween(textOf("first"), 0, textOf("first"), 10));
    expect(popover).toHaveAttribute("data-open", "true");
    fireEvent.pointerDown(pane, { button: 0 });
    expect(popover).toHaveAttribute("data-open", "false");
    fireEvent.pointerUp(document);
    document.getSelection()!.collapseToEnd();
    document.dispatchEvent(new Event("selectionchange"));
    await nextFrame();
    expect(popover).toHaveAttribute("data-open", "false");
  });

  it("closes on scroll and returns once the scroll settles", async () => {
    const { pane, popover } = setup();
    await dragSelect(pane, () => selectBetween(textOf("first"), 0, textOf("first"), 10));
    vi.useFakeTimers();
    fireEvent.scroll(pane);
    expect(popover).toHaveAttribute("data-open", "false");
    act(() => {
      vi.advanceTimersByTime(QUOTE_POPOVER_SCROLL_SETTLE_MS - 1);
    });
    expect(popover).toHaveAttribute("data-open", "false");
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(popover).toHaveAttribute("data-open", "true");
  });

  it("closes when the window loses focus", async () => {
    const { pane, popover } = setup();
    await dragSelect(pane, () => selectBetween(textOf("first"), 0, textOf("first"), 10));
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(popover).toHaveAttribute("data-open", "false");
  });

  it("stays closed after Escape until the selection changes", async () => {
    const { pane, popover } = setup();
    await dragSelect(pane, () => selectBetween(textOf("first"), 0, textOf("first"), 10));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(popover).toHaveAttribute("data-open", "false");
    expect(document.getSelection()!.isCollapsed).toBe(false);
    vi.useFakeTimers();
    fireEvent.scroll(pane);
    act(() => {
      vi.advanceTimersByTime(QUOTE_POPOVER_SCROLL_SETTLE_MS);
    });
    expect(popover).toHaveAttribute("data-open", "false");
    vi.useRealTimers();
    await dragSelect(pane, () => selectBetween(textOf("first"), 0, textOf("first"), 12));
    expect(popover).toHaveAttribute("data-open", "true");
  });

  it("offers the button again when a dismissed selection is made again", async () => {
    const { pane, popover } = setup();
    const select = () => selectBetween(textOf("first"), 4, textOf("first"), 10);
    await dragSelect(pane, select);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(popover).toHaveAttribute("data-open", "false");
    document.getSelection()!.collapseToEnd();
    document.dispatchEvent(new Event("selectionchange"));
    await nextFrame();
    // A second double-click on the same word: the same nodes and offsets.
    select();
    document.dispatchEvent(new Event("selectionchange"));
    await nextFrame();
    expect(popover).toHaveAttribute("data-open", "true");
  });

  it("returns focus to the transcript when Escape closes the focused button", async () => {
    const { pane } = setup();
    await dragSelect(pane, () => selectBetween(textOf("first"), 0, textOf("first"), 10));
    const button = screen.getByRole("button", { name: "Quote in composer" });
    act(() => button.focus());
    fireEvent.keyDown(button, { key: "Escape" });
    expect(pane).toHaveFocus();
  });

  it("closes when the selected row leaves the virtual window", async () => {
    const { pane, popover } = setup();
    await dragSelect(pane, () => selectBetween(textOf("first"), 0, textOf("first"), 10));
    act(() => {
      screen.getByTestId("answer").closest("article")!.remove();
    });
    document.dispatchEvent(new Event("selectionchange"));
    await nextFrame();
    expect(popover).toHaveAttribute("data-open", "false");
  });

  it("closes when the selection moves into the composer", async () => {
    const { pane, popover } = setup();
    await dragSelect(pane, () => selectBetween(textOf("first"), 0, textOf("first"), 10));
    act(() => screen.getByRole("textbox", { name: "Message" }).focus());
    document.getSelection()!.removeAllRanges();
    document.dispatchEvent(new Event("selectionchange"));
    await nextFrame();
    expect(popover).toHaveAttribute("data-open", "false");
  });
});

describe("selectionToQuoteMarkdown", () => {
  function answerRange(start: [string, number], end: [string, number]) {
    setup();
    const range = selectBetween(textOf(start[0]), start[1], textOf(end[0]), end[1]);
    const answer = quotableAnswerForRange(range, screen.getByTestId("pane"));
    expect(answer).toBe(screen.getByTestId("answer"));
    return { range, answer: answer! };
  }

  it("fences a selection inside a code block with its language", () => {
    const { range, answer } = answerRange(["code", 0], ["code", 26]);
    expect(formatQuoteBlock(selectionToQuoteMarkdown(range, answer)!)).toBe(
      "> ```ts\n> socket.on(\"error\", retry);\n> ```",
    );
  });

  it("keeps a selection inside inline code as code", () => {
    const { range, answer } = answerRange(["first", 0], ["first", 0]);
    const code = screen.getByTestId("first").querySelector("code")!.firstChild!;
    range.setStart(code, 1);
    range.setEnd(code, 4);
    expect(selectionToQuoteMarkdown(range, answer)).toBe("`rro`");
  });

  it("gives nothing for a selection of only whitespace", () => {
    const { range, answer } = answerRange(["first", 3], ["first", 4]);
    expect(selectionToQuoteMarkdown(range, answer)).toBeUndefined();
  });
});
