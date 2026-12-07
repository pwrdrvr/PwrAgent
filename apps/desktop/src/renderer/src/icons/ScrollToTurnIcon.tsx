import { memo } from "react";
import { resolveIconSvgProps, type IconProps } from "./icon-types";

/** Downward arrow onto a bar — "Show in transcript" jump action. */
export const ScrollToTurnIcon = memo(function ScrollToTurnIcon(props: IconProps) {
  return (
    <svg {...resolveIconSvgProps(props)}>
      <path d="M12 4v13" />
      <path d="m6 11 6 6 6-6" />
      <path d="M4.5 20h15" />
    </svg>
  );
});
