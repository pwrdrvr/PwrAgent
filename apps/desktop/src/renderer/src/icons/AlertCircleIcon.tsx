import { memo } from "react";
import { resolveIconSvgProps, type IconProps } from "./icon-types";

/** A problem that needs the operator: the Info circle's shape, with "!". */
export const AlertCircleIcon = memo(function AlertCircleIcon(props: IconProps) {
  return (
    <svg {...resolveIconSvgProps(props)}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7.5v5.5" />
      <path d="M12 16.5h.01" />
    </svg>
  );
});
