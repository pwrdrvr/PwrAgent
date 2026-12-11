import { useLayoutEffect, useState, type RefObject } from "react";
import { useThreadColumnFitState } from "../thread-detail/useThreadColumnFit";

/** Lines a peeked draft still shows (`data-column-fit~="peek"` in app.css). */
const PEEK_LINES = 2;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Line boxes in the draft, block by block: the gaps between paragraphs are
 *  not lines. */
function countDraftLines(editor: HTMLElement): number | undefined {
  const lineHeight = Number.parseFloat(getComputedStyle(editor).lineHeight);
  if (!Number.isFinite(lineHeight) || lineHeight <= 0) return undefined;
  let lines = 0;
  for (const block of editor.children) {
    lines += Math.max(1, Math.round(block.getBoundingClientRect().height / lineHeight));
  }
  return lines;
}

/**
 * The pill under a draft the thread column folded to its peek (focus in the
 * thread terminal, column too short for the whole draft). It says what the
 * fold hides and puts the caret back in the draft; focus there unfolds it.
 */
export function ComposerPeekBar({ inputWrapRef, attachmentCount, onExpand }: {
  inputWrapRef: RefObject<HTMLDivElement | null>;
  attachmentCount: number;
  onExpand: () => void;
}) {
  const { peek } = useThreadColumnFitState();
  const [hiddenLines, setHiddenLines] = useState(0);
  useLayoutEffect(() => {
    if (!peek) return;
    const editor = inputWrapRef.current?.querySelector<HTMLElement>(".composer-tiptap-input__editor");
    if (!editor) return;
    // The peek shows the draft's opening, not wherever the five-line cap had
    // it scrolled. Focus scrolls the caret back into view on the way out.
    const scroller = editor.closest<HTMLElement>(".composer-tiptap-input");
    if (scroller) scroller.scrollTop = 0;
    const recount = () => {
      const lines = countDraftLines(editor);
      if (lines !== undefined) setHiddenLines(Math.max(0, lines - PEEK_LINES));
    };
    recount();
    // Text can arrive while the draft is folded (dictation, a terminal
    // snippet); the editor grows, so recount when it does.
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(recount);
    observer.observe(editor);
    return () => observer.disconnect();
  }, [inputWrapRef, peek]);

  if (!peek) return null;
  const parts = [
    hiddenLines > 0 ? plural(hiddenLines, "more line", "more lines") : undefined,
    attachmentCount > 0 ? plural(attachmentCount, "attachment", "attachments") : undefined,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  const label = parts.join(" · ");
  return (
    <div className="composer__peek">
      <button
        type="button"
        className="composer__peek-button"
        // The accessible name carries the visible text verbatim (label in name).
        aria-label={`Show the whole draft, ${label}`}
        // Act on press: focusing this button would put focus in the composer,
        // which unfolds the draft and unmounts the pill before the click.
        onMouseDown={(event) => {
          if (event.button !== 0) return;
          event.preventDefault();
          onExpand();
        }}
        onClick={onExpand}
      >
        {label}
      </button>
    </div>
  );
}
