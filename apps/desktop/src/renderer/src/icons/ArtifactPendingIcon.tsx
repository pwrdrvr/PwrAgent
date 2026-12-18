import { memo } from "react";
import { resolveIconSvgProps, type IconProps } from "./icon-types";

/** Dashed page outline for loading, error, link-only, or unknown PR artifacts. */
export const ArtifactPendingIcon = memo(function ArtifactPendingIcon(props: IconProps) {
  return (
    <svg {...resolveIconSvgProps(props)}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="2" strokeDasharray="3 2.4" />
      <path d="M3.5 9h17" />
    </svg>
  );
});
