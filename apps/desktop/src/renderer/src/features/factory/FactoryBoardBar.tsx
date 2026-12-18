import { useRef, type KeyboardEvent } from "react";
import { LightningIcon } from "../../icons";
import { nextRovingIndex } from "../../lib/roving-index";
import type { FactoryViewMode } from "./factory-view-preferences";

const BOARD_LAYOUTS: readonly FactoryViewMode[] = ["kanban", "timeline"];

export interface FactoryBoardBarProps {
  viewMode: FactoryViewMode;
  onSelectViewMode: (next: FactoryViewMode) => void;
  /** Row counts, such as "5 pull requests · 4 pre-PR". */
  summary: string;
  /** owner/name when the scope is a single repository. */
  repositorySlug?: string;
  /** Label for the batch prepare button; omitted when nothing is unstarted. */
  batchLabel?: string;
  onOpenBatch: () => void;
}

/**
 * The Board's own toolbar. The Kanban | Timeline switch lives here, beside the
 * rows it lays out, rather than in the window-wide view bar: only the Board
 * has layouts, and the view bar's right side is already full at desktop widths.
 *
 * The switch and the batch button keep their full size; the counts and the
 * repository name give way, so the row never outgrows its 40px band.
 */
export function FactoryBoardBar(props: FactoryBoardBarProps) {
  const { viewMode, onSelectViewMode, summary, repositorySlug, batchLabel, onOpenBatch } = props;
  const tabRefs = useRef<Partial<Record<FactoryViewMode, HTMLButtonElement | null>>>({});
  // A tablist holds one tab stop; the arrow keys, Home and End move it.
  const onTabKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const next = nextRovingIndex(BOARD_LAYOUTS.indexOf(viewMode), BOARD_LAYOUTS.length, event.key);
    const layout = next === undefined ? undefined : BOARD_LAYOUTS[next];
    if (!layout) return;
    event.preventDefault();
    onSelectViewMode(layout);
    tabRefs.current[layout]?.focus();
  };
  return (
    <div className="factory-board-v3__bar">
      <div
        className="factory-segmented factory-segmented--sm"
        role="tablist"
        aria-label="Board layout"
        data-testid="factory-board-mode"
        onKeyDown={onTabKeyDown}
      >
        <button
          type="button"
          role="tab"
          ref={(element) => { tabRefs.current.kanban = element; }}
          aria-selected={viewMode === "kanban"}
          tabIndex={viewMode === "kanban" ? 0 : -1}
          onClick={() => onSelectViewMode("kanban")}
        >
          Kanban
        </button>
        <button
          type="button"
          role="tab"
          ref={(element) => { tabRefs.current.timeline = element; }}
          aria-selected={viewMode === "timeline"}
          tabIndex={viewMode === "timeline" ? 0 : -1}
          onClick={() => onSelectViewMode("timeline")}
        >
          Timeline
        </button>
      </div>
      {/* The full counts and repository name when the bar cuts them. */}
      <span
        className="factory-num factory-board-v3__summary tooltip-target"
        data-tooltip={summary}
        data-tooltip-if-clipped=""
        data-tooltip-clip=""
      >
        {summary}
      </span>
      {repositorySlug ? (
        <span
          className="factory-mono factory-board-v3__repo tooltip-target"
          data-tooltip={repositorySlug}
          data-tooltip-format="identifier"
          data-tooltip-if-clipped=""
          data-tooltip-clip=""
        >
          {repositorySlug}
        </span>
      ) : null}
      {batchLabel ? (
        <button
          type="button"
          className="button button--secondary factory-btn--sm factory-board-v3__batch"
          data-testid="factory-board-batch"
          onClick={onOpenBatch}
        >
          <LightningIcon size={13} />
          {batchLabel}
        </button>
      ) : null}
    </div>
  );
}
