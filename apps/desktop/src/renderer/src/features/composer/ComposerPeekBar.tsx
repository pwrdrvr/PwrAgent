import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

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
 *
 * The pill stays mounted and app.css shows it only under
 * `.thread-view__primary[data-column-fit~="peek"]`, so it appears and goes in
 * the same frame as the fold. Driving it from React state put its height a
 * frame behind the fit, which then had to fit the column a second time.
 */
export function ComposerPeekBar({ inputWrapRef, attachmentCount, onExpand }: {
  inputWrapRef: RefObject<HTMLDivElement | null>;
  attachmentCount: number;
  onExpand: () => void;
}) {
  const [hiddenLines, setHiddenLines] = useState(0);
  // Observer callbacks recount on every resize; only a new count is worth a
  // render.
  const hiddenRef = useRef(0);
  useLayoutEffect(() => {
    const wrap = inputWrapRef.current;
    // Only the thread column folds its draft.
    const column = wrap?.closest<HTMLElement>(".thread-view__primary");
    if (!wrap || !column || typeof ResizeObserver === "undefined") return;
    let editor: HTMLElement | null = null;
    const isPeeking = () =>
      (column.getAttribute("data-column-fit") ?? "").split(/\s+/).includes("peek");
    // Observer callbacks run outside React, between the fit's write and the
    // paint; only the layout effect's own call is inside a commit.
    let inCommit = true;
    const recount = () => {
      if (!editor) return;
      if (!isPeeking()) {
        // While the pill is hidden (`display: none`), only track whether the
        // draft exceeds two lines so the pill is already mounted on the frame
        // `peek` activates, without an O(blocks) layout walk or React render on
        // every newline typed.
        const style = getComputedStyle(editor);
        const lineHeight = Number.parseFloat(style.lineHeight);
        if (!Number.isFinite(lineHeight) || lineHeight <= 0) return;
        const padding = (Number.parseFloat(style.paddingTop) || 0)
          + (Number.parseFloat(style.paddingBottom) || 0);
        const hasHidden = editor.getBoundingClientRect().height - padding > lineHeight * (PEEK_LINES + 0.5);
        const nextHidden = hasHidden ? Math.max(1, hiddenRef.current) : 0;
        if (nextHidden === hiddenRef.current) return;
        hiddenRef.current = nextHidden;
        setHiddenLines(nextHidden);
        return;
      }
      const lines = countDraftLines(editor);
      if (lines === undefined) return;
      const hidden = Math.max(0, lines - PEEK_LINES);
      if (hidden === hiddenRef.current) return;
      hiddenRef.current = hidden;
      // The pill shows now, and the fit turned `peek` on from an animation
      // frame: an update left to React's scheduler commits a task later, so
      // the fold would paint the placeholder count ("1 more line") first.
      if (inCommit) setHiddenLines(hidden);
      else flushSync(() => setHiddenLines(hidden));
    };
    const resize = new ResizeObserver(recount);
    // The editor element is replaced when the composer remounts its input
    // (another thread); follow it.
    const bind = () => {
      const next = wrap.querySelector<HTMLElement>(".composer-tiptap-input__editor");
      if (next === editor) return;
      resize.disconnect();
      editor = next;
      if (editor) resize.observe(editor);
      recount();
    };
    bind();
    inCommit = false;
    const remounts = new MutationObserver(bind);
    remounts.observe(wrap, { childList: true, subtree: true });
    const peekObserver = new MutationObserver(() => {
      if (isPeeking()) recount();
    });
    peekObserver.observe(column, { attributes: true, attributeFilter: ["data-column-fit"] });
    return () => {
      peekObserver.disconnect();
      remounts.disconnect();
      resize.disconnect();
    };
  }, [inputWrapRef]);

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
        // which unfolds the draft and hides the pill before the click.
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
