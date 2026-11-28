import { Fragment, type ReactNode } from "react";
import { splitPathWrappingText } from "./path-wrapping-segments";

/**
 * Text whose paths wrap at directory boundaries.
 *
 * A browser prefers to end a line after a hyphen and never after a slash,
 * so `…/skills/token-miser-live-test/SKILL.md` used to break as
 * `…/skills/token-` / `miser-live-test/SKILL.md`. Each path segment here is
 * an inline block: a line may end only between segments, and a single
 * segment wider than the box still wraps inside itself
 * (`.path-wrapping-text__segment`), so nothing overflows.
 */
export function PathWrappingText({ text }: { text: string }): ReactNode {
  const pieces = splitPathWrappingText(text);
  if (!pieces.some((piece) => piece.kind === "path")) return text;
  return pieces.map((piece, pieceIndex) =>
    piece.kind === "text"
      ? <Fragment key={pieceIndex}>{piece.text}</Fragment>
      : (
        <span key={pieceIndex} className="path-wrapping-text">
          {piece.segments.map((segment, segmentIndex) => (
            <span key={segmentIndex} className="path-wrapping-text__segment">{segment}</span>
          ))}
        </span>
      ),
  );
}
