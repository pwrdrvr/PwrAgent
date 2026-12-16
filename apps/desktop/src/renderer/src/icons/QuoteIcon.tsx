import { memo } from "react";
import { resolveIconSvgProps, type IconProps } from "./icon-types";

/**
 * A pair of opening quotation marks: each a square bowl with a tail that
 * curls down and left. Used by the transcript's Quote action, which adds a
 * selected passage to the draft as a Markdown quote.
 */
export const QuoteIcon = memo(function QuoteIcon(props: IconProps) {
  return (
    <svg {...resolveIconSvgProps(props)}>
      <path d="M10 7H6a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h3.5v1a3.5 3.5 0 0 1-3.5 3.5" />
      <path d="M19 7h-4a1 1 0 0 0-1 1v4a1 1 0 0 0 1 1h3.5v1a3.5 3.5 0 0 1-3.5 3.5" />
    </svg>
  );
});
