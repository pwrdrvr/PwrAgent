import type { ReactNode } from "react";
import { layoutIdentifierTooltip } from "./identifier-tooltip-lines";

/**
 * A branch name or a path as tooltip text: mono, one explicit line per laid
 * out row (`layoutIdentifierTooltip`), the middle of a very long value elided.
 * Several values (a thread's folders) are set apart by a small gap, so a
 * wrapped path does not read as the start of the next one.
 * The lines are drawn for the eye only; a screen reader reads the whole value
 * once, unbroken and unelided, from the hidden label.
 */
export function IdentifierTooltipText({ text }: { text: string }): ReactNode {
  const { values } = layoutIdentifierTooltip(text);
  return (
    <span className="identifier-tooltip">
      <span className="identifier-tooltip__label">{text}</span>
      <span aria-hidden="true" className="identifier-tooltip__values">
        {values.map((lines, valueIndex) => (
          <span key={valueIndex} className="identifier-tooltip__value">
            {lines.map((line, lineIndex) => (
              <span key={lineIndex} className="identifier-tooltip__line">{line}</span>
            ))}
          </span>
        ))}
      </span>
    </span>
  );
}
