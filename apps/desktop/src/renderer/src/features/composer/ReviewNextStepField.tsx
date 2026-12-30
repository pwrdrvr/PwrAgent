import { reviewStepTooLong, REVIEW_STEP_TOO_LONG } from "@pwragent/shared/contracts/review-continuation";
import { useId, useRef } from "react";
import type { FederationTarget } from "@pwragent/shared/contracts/federation";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";

export function supportsReviewNextStep(target: FederationTarget | undefined, negotiatedOwner?: string): boolean {
  return target?.scope !== "remote" || target.instanceId === negotiatedOwner;
}

export function reviewNextStepError(supported: boolean | undefined, value?: string): string | undefined {
  const step = value?.trim();
  if (!step) return;
  if (!supported) return "This connection can't carry a next step right now. Clear it to start the review.";
  return reviewStepTooLong(step) ? REVIEW_STEP_TOO_LONG : undefined;
}

const SUGGESTED_NEXT_STEP = "Make a PR";

/** Whether a thread's pull requests leave room for a new one. */
export function suggestsPullRequest(prs: readonly Pick<PrSummary, "lifecycleState">[] | undefined): boolean {
  return !prs?.some((pr) => pr.lifecycleState !== "merged" && pr.lifecycleState !== "closed");
}

/**
 * What the thread does after the review, in the composer's review panel and in
 * Star Map's Start review card. The owner sends the text once, after the
 * review and any Auto-fix turn succeed. It lasts for one review, so it is
 * never remembered or filled in.
 */
export function ReviewNextStepField(props: {
  value: string;
  autoFix: boolean;
  disabled?: boolean;
  /** False once a pull request makes "Make a PR" the wrong next step. */
  suggestPullRequest: boolean;
  onChange: (value: string) => void;
  onSubmit: () => void;
}) {
  const id = useId();
  const inputRef = useRef<HTMLTextAreaElement>(null);
  return (
    <div className="composer__review-next" data-disabled={props.disabled ? "" : undefined}>
      <label htmlFor={id}>Then</label>
      <div className="composer__review-input composer__review-next-box">
        <textarea
          ref={inputRef}
          id={id}
          rows={1}
          aria-label="Then, after the review"
          aria-describedby={`${id}-description`}
          disabled={props.disabled}
          placeholder="Next step (optional)"
          value={props.value}
          onChange={(event) => props.onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey
              || event.nativeEvent.isComposing || event.keyCode === 229) return;
            event.preventDefault();
            props.onSubmit();
          }}
        />
        {props.suggestPullRequest && !props.value && !props.disabled ? (
          <button
            type="button"
            aria-label={`Use next step: ${SUGGESTED_NEXT_STEP}`}
            className="composer__review-next-suggestion"
            data-review-suggestion
            onClick={() => {
              props.onChange(SUGGESTED_NEXT_STEP);
              inputRef.current?.focus();
            }}
          >
            {SUGGESTED_NEXT_STEP}
          </button>
        ) : null}
      </div>
      <span className="composer__review-next-sr" id={`${id}-description`}>
        {props.autoFix
          ? "This thread's agent runs this after the review and its fixes succeed."
          : REVIEW_NEXT_STEP_OPEN_FINDINGS}
      </span>
    </div>
  );
}

export const REVIEW_NEXT_STEP_OPEN_FINDINGS =
  "The next step runs when the review finishes, with its findings still open.";
