// The archive cleanup notice's body: a track and one row per cleanup slot.
// A batch can run for minutes in a bottom-anchored stack, where every pixel
// the card gains moves its top edge. So the rows are a fixed count, each one
// line, and an idle slot keeps its row: the card's height never follows how
// many jobs are running or how long their paths are.

export type ArchiveCleanupSlotRow = {
  key: string;
  /** The archived thread's title, or the checkout label when none is known. */
  name: string;
  /** Short checkout label beside a thread title; omitted when `name` is it. */
  checkout?: string;
  worktreePath?: string;
};

export function ArchiveCleanupProgressBody(props: {
  percent: number;
  label: string;
  rows: readonly (ArchiveCleanupSlotRow | undefined)[];
  minimized: boolean;
}) {
  return (
    <div className="archive-cleanup-progress" data-minimized={props.minimized ? "true" : undefined}>
      <span
        aria-label={props.label}
        // The card is a live region; the counts above already announce
        // progress, so the bar and the rows stay quiet as jobs come and go.
        aria-live="off"
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={props.percent}
        className="progress-strip__track"
        role="progressbar"
      >
        <i style={{ width: `${props.percent}%` }} />
      </span>
      {props.minimized ? null : (
        <ul aria-label="Checkouts being removed" aria-live="off" className="archive-cleanup-progress__slots">
          {props.rows.map((row, index) => row ? (
            <li
              className={`archive-cleanup-progress__slot${row.worktreePath ? " tooltip-target" : ""}`}
              data-slot={index}
              data-tooltip={row.worktreePath}
              key={`slot-${index}`}
            >
              <span className="archive-cleanup-progress__name">{row.name}</span>
              {row.checkout ? <span className="archive-cleanup-progress__checkout">{row.checkout}</span> : null}
            </li>
          ) : (
            <li
              aria-hidden="true"
              className="archive-cleanup-progress__slot archive-cleanup-progress__slot--idle"
              data-slot={index}
              key={`slot-${index}`}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
