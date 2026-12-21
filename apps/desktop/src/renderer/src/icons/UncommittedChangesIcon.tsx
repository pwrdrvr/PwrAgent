import { memo } from "react";
import { resolveIconSvgProps, type IconProps } from "./icon-types";

/** Uncommitted working-tree changes: document with a filled modification dot. */
export const UncommittedChangesIcon = memo(function UncommittedChangesIcon(props: IconProps) {
  return (
    <svg {...resolveIconSvgProps(props)}>
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z" />
      <path d="M14 2v6h6" />
      <circle cx="12" cy="15" r="2.5" fill="currentColor" stroke="none" />
    </svg>
  );
});
