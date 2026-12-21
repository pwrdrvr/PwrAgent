import { memo } from "react";
import { resolveIconSvgProps, type IconProps } from "./icon-types";

/** Unpushed commits: upward arrow above a push baseline. */
export const UnpushedCommitsIcon = memo(function UnpushedCommitsIcon(props: IconProps) {
  return (
    <svg {...resolveIconSvgProps(props)}>
      <path d="M12 16V4" />
      <path d="m7 9 5-5 5 5" />
      <path d="M5 20h14" />
    </svg>
  );
});
