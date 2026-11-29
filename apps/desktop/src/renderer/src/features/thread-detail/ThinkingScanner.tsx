import { memo } from "react";
import { createSharedEpochAnimation } from "../../lib/shared-animation-epoch";

type ThinkingScannerProps = {
  compact?: boolean;
};

// Pin every beam to the shared document-timeline origin so scanners mounted
// during separate commits, moved via insertBefore, or restored after Reduce
// Motion / Calm motion flips sweep together on the compositor with no timer.
const thinkingScannerEpoch = createSharedEpochAnimation({
  selector: ".thinking-scanner__beam",
  animationName: "pwragent-thinking-scanner-sweep",
  respectsCalmMotion: () => true,
});

export const ThinkingScanner = memo(function ThinkingScanner(props: ThinkingScannerProps = {}) {
  return (
    <div
      aria-hidden="true"
      className={`thinking-scanner${props.compact ? " thinking-scanner--mini" : ""}`}
    >
      <div
        className="thinking-scanner__beam"
        onAnimationStart={thinkingScannerEpoch.onAnimationStart}
        ref={thinkingScannerEpoch.ref}
      />
    </div>
  );
});
