import { memo } from "react";
import { createSharedEpochAnimation } from "../lib/shared-animation-epoch";

/**
 * The renderer's one busy ring. Every surface that shows one renders it
 * through this component; `reduced-motion-contract.test.ts` fails on a raw
 * `pending-spinner` class anywhere else.
 *
 * Every spinning ring pins its `pending-spinner-spin` CSS animation to the
 * shared document-timeline epoch (`startTime = 0`) so rings mounted at
 * different times — such as stacked "Starting…" rows in the to-do launch tray
 * — rotate in lockstep on the compositor without a timer or React tick. Under
 * Calm motion, paired rings keep their own mount-time start so their two-turn
 * animation does not end immediately, then re-pin when Calm turns off;
 * standalone rings stay infinite and stay pinned in every motion mode.
 *
 * The ring is always decorative and `aria-hidden`. Give the busy state to
 * something a screen reader can read: text beside the ring naming the work,
 * or `aria-busy` on the control.
 *
 * `pairing` is the ring's reduced-motion decision, and every caller makes it:
 *
 * - `paired`: the ring sits beside visible text naming the work, such as
 *   "Saving…" or a provider row's current step. Under reduced motion it stops
 *   and goes accent-tinted, and the text carries the state.
 * - `standalone`: the motion is the surface's only progress signal, such as
 *   the composer Run button's bare ring. It keeps spinning under reduced
 *   motion. `standaloneReason` says why, so the choice reads at the call site
 *   and in review.
 *
 * See the comments above `.pending-spinner` and its reduced-motion query in
 * `styles/app.css`.
 */
const pendingSpinnerEpoch = createSharedEpochAnimation({
  selector: ".pending-spinner",
  animationName: "pending-spinner-spin",
  respectsCalmMotion: (element) => element.classList.contains("pending-spinner--paired"),
});

// Separate stable ref callbacks per pairing so switching `pairing` on a
// mounted ring re-runs the ref once, without re-running on unrelated renders.
function syncPairedPendingSpinner(element: HTMLSpanElement | null): void {
  if (element) {
    pendingSpinnerEpoch.pin(element);
  }
}

function syncStandalonePendingSpinner(element: HTMLSpanElement | null): void {
  if (element) {
    pendingSpinnerEpoch.pin(element);
  }
}

type PendingSpinnerSize = {
  /** 12px beside 12px text, or 18px in a preview tile. Default 14px. */
  size?: "sm" | "lg";
};

export type PendingSpinnerProps = PendingSpinnerSize & (
  | {
      pairing: "paired";
      standaloneReason?: never;
    }
  | {
      pairing: "standalone";
      /** Why motion is the only progress signal here. Not rendered. */
      standaloneReason: string;
    }
);

export const PendingSpinner = memo(function PendingSpinner(props: PendingSpinnerProps) {
  const className = [
    "pending-spinner",
    props.size ? `pending-spinner--${props.size}` : "",
    props.pairing === "paired" ? "pending-spinner--paired" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <span
      aria-hidden="true"
      className={className}
      onAnimationStart={pendingSpinnerEpoch.onAnimationStart}
      ref={props.pairing === "paired" ? syncPairedPendingSpinner : syncStandalonePendingSpinner}
    />
  );
});
