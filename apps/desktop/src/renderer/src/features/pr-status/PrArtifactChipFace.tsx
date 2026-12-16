import type { ReactNode } from "react";
import {
  ArtifactHtmlIcon,
  ArtifactPageIcon,
  ArtifactPendingIcon,
  ArtifactStackIcon,
} from "../../icons";
import type { ArtifactFormatKind } from "./pr-artifact-format";

export type ArtifactMarkKind = ArtifactFormatKind | "pending" | "tab";

export function renderArtifactMark(kind: ArtifactMarkKind, size: number = 12): ReactNode {
  switch (kind) {
    case "generic":
      return <ArtifactPageIcon size={size} aria-hidden="true" />;
    case "embedded_html":
      return <ArtifactHtmlIcon size={size} aria-hidden="true" />;
    case "tab":
      return <ArtifactStackIcon size={size} aria-hidden="true" />;
    case "pending":
    case "unknown":
      return <ArtifactPendingIcon size={size} aria-hidden="true" />;
  }
}

/**
 * Face of an inline GitHub PR Artifact chip in the `.pr-chip` family:
 * format mark, single-line label (max 34ch), optional tab count, and `#N`
 * parent PR tag behind a hairline rule.
 */
export function PrArtifactChipFace(props: {
  markKind: ArtifactMarkKind;
  label: string;
  prNumber: number;
  countText?: string;
}) {
  return (
    <>
      <span className="pr-chip__mark" aria-hidden="true">
        {renderArtifactMark(props.markKind, 12)}
      </span>
      <span className="pr-artifact-chip__label">{props.label}</span>
      {props.countText ? (
        <>
          {" "}
          <span className="pr-artifact-chip__count" aria-hidden="true">
            {props.countText}
          </span>
        </>
      ) : null}
      {" "}
      <span className="pr-artifact-chip__ctx" aria-hidden="true">
        {`#${props.prNumber}`}
      </span>
    </>
  );
}
