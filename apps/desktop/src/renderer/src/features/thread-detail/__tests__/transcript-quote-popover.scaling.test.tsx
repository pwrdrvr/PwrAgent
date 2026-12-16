import { act, cleanup, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { TranscriptQuotePopover } from "../TranscriptQuotePopover";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.getSelection()?.removeAllRanges();
});

function Card(props: { index: number }) {
  const paneRef = useRef<HTMLDivElement>(null);
  return (
    <>
      <div ref={paneRef} className="transcript-list__items">
        <article className="transcript-message transcript-message--assistant">
          <div className="transcript-message__text"><p>Answer {props.index}</p></div>
        </article>
      </div>
      <TranscriptQuotePopover scrollContainerRef={paneRef} onQuote={() => undefined} />
    </>
  );
}

/**
 * Frames scheduled while the operator types `keystrokes` characters into a
 * composer, with `cards` transcripts mounted (Star Map chat cards). Every
 * keystroke moves the caret, which fires `selectionchange` document-wide.
 */
function framesWhileTyping(cards: number, keystrokes: number): number {
  render(
    <>
      {Array.from({ length: cards }, (_, index) => <Card key={index} index={index} />)}
      <textarea aria-label="Message" defaultValue="Draft" />
    </>,
  );
  const composer = document.querySelector("textarea")!;
  const frames = vi.spyOn(window, "requestAnimationFrame");
  act(() => {
    for (let key = 0; key < keystrokes; key += 1) {
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      const range = document.createRange();
      range.setStart(composer, 0);
      selection.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
    }
  });
  const count = frames.mock.calls.length;
  frames.mockRestore();
  cleanup();
  return count;
}

// Typing in one card's composer looked at the selection once per mounted
// transcript per keystroke: N cards × K keys. Only a transcript holding the
// selection, or one whose button shows, has anything to do.
it("does no work per keystroke for transcripts the selection is not in", () => {
  const few = framesWhileTyping(4, 20);
  const many = framesWhileTyping(16, 20);
  expect({ few, many }).toEqual({ few: 0, many: 0 });
});
