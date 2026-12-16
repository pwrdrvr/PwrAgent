import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { CompactStackMembership } from "@pwragent/shared/stacks/stack-status";
import type { TooltipKeep } from "../../lib/useViewportTooltip";
import { copyText } from "../../lib/copy-text";
import { PrCardMergeControl } from "./PrCardMergeControl";
import type { PrCardMerge } from "./pull-request-merge-context";

export type { PrCardMerge } from "./pull-request-merge-context";

export function PrCardActions(props: {
  pr: PrSummary;
  onDismiss: () => void;
  onDetach?: () => void;
  merge?: PrCardMerge;
  /** The PR's stack membership: a GitHub stack's merge can land layers below it. */
  stack?: CompactStackMembership;
  onLayoutChange: (keep?: TooltipKeep) => void;
  /** Keep action buttons in the Tab order and exposed to assistive tech (paged artifact card). */
  interactive?: boolean;
}) {
  const { pr, onDismiss, onDetach, merge, interactive = false } = props;
  const buttonTabIndex = interactive ? 0 : -1;
  // Pointer shortcuts. The chip or list row keeps the keyboard's route to
  // these actions, and its description announces only the details.
  const buttons = (
    <>
      <button
        type="button"
        tabIndex={buttonTabIndex}
        className="pr-status-card__action"
        onClick={() => {
          onDismiss();
          void copyText(pr.url);
        }}
      >
        Copy URL
      </button>
      {onDetach ? (
        <button
          type="button"
          tabIndex={buttonTabIndex}
          className="pr-status-card__action pr-status-card__action--detach"
          onClick={onDetach}
        >
          Detach
        </button>
      ) : null}
    </>
  );
  return merge ? (
    <PrCardMergeControl
      key={pr.url}
      pr={pr}
      {...merge}
      {...(props.stack ? { stack: props.stack } : {})}
      trailing={buttons}
      onLayoutChange={props.onLayoutChange}
      interactive={interactive}
    />
  ) : (
    <div className="pr-status-card__actions" aria-hidden={interactive ? undefined : "true"}>
      {buttons}
    </div>
  );
}
