import { memo } from "react";
import { resolveIconSvgProps, type IconProps } from "./icon-types";

/**
 * All Machines viewer glyph: three connected constellation nodes representing
 * the consolidated fleet view.
 */
export const AllMachinesIcon = memo(function AllMachinesIcon(props: IconProps) {
  return (
    <svg {...resolveIconSvgProps(props)}>
      <path d="M12 6.5 6.5 16.5" />
      <path d="M12 6.5 17.5 16.5" />
      <circle cx="12" cy="5.5" r="2.25" fill="currentColor" stroke="none" />
      <circle cx="6" cy="17.5" r="2" fill="currentColor" stroke="none" />
      <circle cx="18" cy="17.5" r="2" fill="currentColor" stroke="none" />
    </svg>
  );
});
