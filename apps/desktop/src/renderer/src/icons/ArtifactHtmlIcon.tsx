import { memo } from "react";
import { resolveIconSvgProps, type IconProps } from "./icon-types";

/** Page glyph with `< >` chevrons for GitHub `embedded_html` PR artifacts. */
export const ArtifactHtmlIcon = memo(function ArtifactHtmlIcon(props: IconProps) {
  return (
    <svg {...resolveIconSvgProps(props)}>
      <rect x="3.5" y="3.5" width="17" height="17" rx="2" />
      <path d="M3.5 9h17" />
      <path d="m10 12.5-2.25 2.25L10 17" />
      <path d="m14 12.5 2.25 2.25L14 17" />
    </svg>
  );
});
