import { useLayoutEffect, useState, type RefObject } from "react";
import { useThreadColumnFitState } from "../thread-detail/useThreadColumnFit";

/** Lines a peeked draft still shows (`data-column-fit~="peek"` in app.css). */
const PEEK_LINES = 2;

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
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
    const lineHeight = Number.parseFloat(getComputedStyle(editor).lineHeight);
    if (!Number.isFinite(lineHeight) || lineHeight <= 0) return;
    // Count each top-level block's line boxes: the gaps between paragraphs
    // are not lines.
    let lines = 0;
    for (const block of editor.children) {
      lines += Math.max(1, Math.round(block.getBoundingClientRect().height / lineHeight));
    }
    setHiddenLines(Math.max(0, lines - PEEK_LINES));
  }, [inputWrapRef, peek]);

  if (!peek) return null;
  const parts = [
    hiddenLines > 0 ? plural(hiddenLines, "more line", "more lines") : undefined,
    attachmentCount > 0 ? plural(attachmentCount, "attachment", "attachments") : undefined,
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <div className="composer__peek">
      <button
        type="button"
        className="composer__peek-button"
        aria-label={`Show the whole draft: ${parts.join(", ")}`}
        onClick={onExpand}
      >
        {parts.join(" · ")}
      </button>
    </div>
  );
}
