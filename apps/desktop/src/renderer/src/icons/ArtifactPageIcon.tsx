import { memo } from "react";
import { resolveIconSvgProps, type IconProps } from "./icon-types";

/** Page/canvas window glyph used for published and read Claude artifacts. */
export const ArtifactPageIcon = memo(function ArtifactPageIcon(props: IconProps) {
  return (
    <svg {...resolveIconSvgProps(props)}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="2" />
      <path d="M3.5 9h17" />
      <path d="M7.5 13h6" />
      <path d="M7.5 16.5h9" />
    </svg>
  );
});
