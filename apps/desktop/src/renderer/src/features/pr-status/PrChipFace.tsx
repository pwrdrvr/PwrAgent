import type { ReactNode } from "react";
import { CloseIcon, EyeIcon, MergeQueueIcon } from "../../icons";
import { statusPulseRef } from "../../lib/status-pulse";
import type { PrChipQueueBadge } from "./pr-chip-state";

/**
 * What a PR chip shows about its PR: the status dot, the number with its
 * org/repo prefix, the merge queue badge, and the CI watch eye. Every chip
 * for one PR draws these through this component, the row chips in the
 * `+N PRs` list and the stack popover included, so no surface can drop one
 * of them while another shows it. Draft is the PR's state, so its bar sits in
 * the lead with the dot and number and centers under them, not under the
 * badges, ✕ or stack tag beside them.
 */
export function PrChipFace(props: {
  /** `prNumberLabel`'s text: `#12` or `org/repo#12`. */
  label: string;
  /** The `org/repo` part of `label`, or empty. */
  repoPrefix: string;
  /** Pulse the dot: checks failed and others still run. */
  pulse: boolean;
  queueBadge: PrChipQueueBadge | undefined;
  watchingCi: boolean;
  /** A stack layer row's node already draws the dot. */
  hideDot?: boolean;
  /** An open draft (`PrChipPresentation.isDraft`): draw the draft bar. */
  draft?: boolean;
  /**
   * Drawn in the dot's place: an issue's ring or a stack's layers glyph. The
   * mark says what kind of number the chip names; the rest of the face is
   * the PR chip's.
   */
  mark?: ReactNode;
}) {
  const { label, repoPrefix, queueBadge } = props;
  return (
    <>
      <span className="pr-chip__lead">
        {props.mark ?? (props.hideDot ? null : (
          <span
            className="pr-chip__dot"
            aria-hidden="true"
            ref={props.pulse ? statusPulseRef : undefined}
          />
        ))}
        <span className="pr-chip__label">
          {/* A long `org/repo` prefix ellipsizes; the number it names stays. */}
          {repoPrefix ? <span className="pr-chip__repo">{repoPrefix}</span> : null}
          {/* Behind a prefix, the number is what the draft bar marks. */}
          {repoPrefix
            ? <span className="pr-chip__number">{label.slice(repoPrefix.length)}</span>
            : label}
        </span>
        {props.draft ? <span className="pr-chip__draft-bar" aria-hidden="true" /> : null}
      </span>
      {queueBadge ? (
        // The chip's name already says it in words (`prStatusLabel`).
        <span
          aria-hidden="true"
          className={`pr-chip__queue pr-chip__queue--${queueBadge.state}`}
        >
          <MergeQueueIcon size={11} />
          {queueBadge.state === "removed"
            ? <CloseIcon size={9} />
            : queueBadge.position ?? null}
        </span>
      ) : null}
      {props.watchingCi ? (
        // Not a target: the chip is the control, and the card explains it.
        <span className="pr-chip__watch" aria-hidden="true">
          <EyeIcon size={12} />
        </span>
      ) : null}
    </>
  );
}

/** The `org/repo` part of a `prNumberLabel` label, or empty. */
export function prChipRepoPrefix(label: string, showRepoPrefix: boolean): string {
  return showRepoPrefix ? label.slice(0, label.lastIndexOf("#")) : "";
}
