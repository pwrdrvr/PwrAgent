import { memo } from "react";
import { resolveIconSvgProps, type IconProps } from "./icon-types";

/**
 * Two lines that meet and continue as one, read upward: a thread that
 * splits into a new one at this point. Distinct from `BranchIcon`, which is
 * a Git branch, so Fork from here never reads as a Git action.
 */
export const ForkIcon = memo(function ForkIcon(props: IconProps) {
  return (
    <svg {...resolveIconSvgProps(props)}>
      <circle cx="6" cy="5" r="2.5" />
      <circle cx="18" cy="5" r="2.5" />
      <circle cx="12" cy="19" r="2.5" />
      <path d="M6 7.5V9a3 3 0 0 0 3 3h6a3 3 0 0 0 3-3V7.5" />
      <path d="M12 12v4.5" />
    </svg>
  );
});
