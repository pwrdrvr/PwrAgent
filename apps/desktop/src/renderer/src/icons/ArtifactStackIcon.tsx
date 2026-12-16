import { memo } from "react";
import { resolveIconSvgProps, type IconProps } from "./icon-types";

/** Stacked pages glyph for a GitHub PR Artifacts tab link. */
export const ArtifactStackIcon = memo(function ArtifactStackIcon(props: IconProps) {
  return (
    <svg {...resolveIconSvgProps(props)}>
      <rect x="7" y="7" width="14" height="14" rx="2" />
      <path d="M7 11.5h14" />
      <path d="M3.5 16.5V5.5a2 2 0 0 1 2-2h11" />
    </svg>
  );
});
