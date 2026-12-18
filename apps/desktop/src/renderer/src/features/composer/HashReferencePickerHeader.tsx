import type { KeyboardEvent } from "react";
import type { HashReferenceNumericOrder } from "../../lib/hash-reference-preferences";

/**
 * Compact header bar above the composer `#` listbox so operators who use PRs/MRs
 * can stickily choose whether numeric `#12345` references list PRs/MRs or
 * threads first, with zero layout shift as the query changes.
 *
 * Rendered outside `role="listbox"` (matching `SkillPickerHeader`). Buttons stay
 * in the natural keyboard tab order for WCAG 2.1.1 while `onMouseDown` preserves
 * editor focus on pointer clicks and Escape returns focus to the editor.
 */
export function HashReferencePickerHeader(props: {
  numericOrder: HashReferenceNumericOrder;
  onChangeNumericOrder: (next: HashReferenceNumericOrder) => void;
  onDismiss: () => void;
}) {
  const handleButtonKeyDown = (event: KeyboardEvent<HTMLButtonElement>): void => {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      props.onDismiss();
    }
  };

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
          onKeyDown={handleButtonKeyDown}
          onMouseDown={(event) => event.preventDefault()}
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
          onKeyDown={handleButtonKeyDown}
          onMouseDown={(event) => event.preventDefault()}
          type="button"
        >
          Threads
        </button>
      </div>
    </div>
  );
}
