import type { HashReferenceNumericOrder } from "../../lib/hash-reference-preferences";

/**
 * Compact header bar above the composer `#` listbox so operators who use PRs/MRs
 * can stickily choose whether numeric `#12345` references list PRs/MRs or
 * threads first, with zero layout shift as the query changes.
 *
 * Rendered outside `role="listbox"` (matching `SkillPickerHeader`) and keeps
 * focus inside the composer editor via `onMouseDown={(e) => e.preventDefault()}`.
 */
export function HashReferencePickerHeader(props: {
  numericOrder: HashReferenceNumericOrder;
  onChangeNumericOrder: (next: HashReferenceNumericOrder) => void;
}) {
  return (
    <div className="composer__hash-picker-header">
      <span className="composer__hash-picker-label">Numeric #</span>
      <div
        className="composer__hash-picker-toggle"
        role="group"
        aria-label="Numeric # reference order"
      >
        <button
          aria-pressed={props.numericOrder === "prs-first"}
          className={`composer__hash-picker-toggle-option${
            props.numericOrder === "prs-first" ? " is-active" : ""
          }`}
          onClick={() => props.onChangeNumericOrder("prs-first")}
          onMouseDown={(event) => event.preventDefault()}
          tabIndex={-1}
          type="button"
        >
          PRs/MRs
        </button>
        <button
          aria-pressed={props.numericOrder === "threads-first"}
          className={`composer__hash-picker-toggle-option${
            props.numericOrder === "threads-first" ? " is-active" : ""
          }`}
          onClick={() => props.onChangeNumericOrder("threads-first")}
          onMouseDown={(event) => event.preventDefault()}
          tabIndex={-1}
          type="button"
        >
          Threads
        </button>
      </div>
    </div>
  );
}
