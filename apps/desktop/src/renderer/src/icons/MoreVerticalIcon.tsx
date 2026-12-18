import { memo } from "react";
import { resolveIconSvgProps, type IconProps } from "./icon-types";

/**
 * Vertical dots (⋮). Lucide draws each as an r=1 circle under a 2-unit
 * stroke, a dot of radius 2. Filled without a stroke, r=1 gave a 1.2px dot
 * at 14px, and the kebab all but vanished; r=2 restores Lucide's weight.
 */
export const MoreVerticalIcon = memo(function MoreVerticalIcon(props: IconProps) {
  return (
    <svg {...resolveIconSvgProps(props)}>
      <circle cx="12" cy="5" r="2" fill="currentColor" stroke="none" />
      <circle cx="12" cy="12" r="2" fill="currentColor" stroke="none" />
      <circle cx="12" cy="19" r="2" fill="currentColor" stroke="none" />
    </svg>
  );
});
