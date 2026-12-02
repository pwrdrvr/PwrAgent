import { useEffect, useState } from "react";
import type { ThreadStartupStage } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { CheckIcon } from "../../icons/CheckIcon";
import { CloseIcon } from "../../icons/CloseIcon";
import { formatBackendLabel } from "../../lib/backend-label";
import { formatRunningDurationMs, formatStepDurationMs } from "../../lib/format-duration";

type StepState = "running" | "done" | "failed" | "cancelled";

function stepState(stage: ThreadStartupStage): StepState {
  if (stage.endedAt === undefined) return "running";
  return stage.outcome === "failed" ? "failed" : stage.outcome === "cancelled" ? "cancelled" : "done";
}

export function threadStartupStepLabel(
  stage: ThreadStartupStage,
  backend: AppServerBackendKind,
): string {
  const state = stepState(stage);
  if (stage.id === "worktree") {
    return {
      running: "Creating worktree",
      done: "Created worktree",
      failed: "Worktree not created",
      cancelled: "Worktree cancelled",
    }[state];
  }
  if (stage.id === "setup") {
    return {
      running: "Running environment setup",
      done: "Ran environment setup",
      failed: "Environment setup failed",
      cancelled: "Environment setup cancelled",
    }[state];
  }
  const provider = formatBackendLabel(backend);
  return {
    running: `Starting ${provider} thread`,
    done: `Started ${provider} thread`,
    failed: `${provider} thread not started`,
    cancelled: `${provider} thread cancelled`,
  }[state];
}

/**
 * The steps a thread start has taken, each with its time: a running step
 * counts up, a finished one keeps its duration. Times are the owner's clock.
 */
export function ThreadStartupSteps(props: {
  stages: readonly ThreadStartupStage[];
  backend: AppServerBackendKind;
  /** Cancellation was requested and the running step is stopping. */
  cancelling?: boolean;
  /** This machine's clock minus the owner's; a remote owner's clock can differ. */
  ownerClockOffsetMs?: number;
}) {
  // A skipped step is a worktree request that fell back to the checkout.
  const stages = props.stages.filter((stage) => stage.outcome !== "skipped");
  const runningSince = stages.find((stage) => stage.endedAt === undefined)?.startedAt;
  const [now, setNow] = useState(() => Date.now());
  // Restarts with each new running step, so it never shows the last step's clock.
  useEffect(() => {
    if (runningSince === undefined) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [runningSince]);
  if (!stages.length) return null;
  return (
    <ol className="thread-startup-steps" aria-label="Startup steps">
      {stages.map((stage) => {
        const state = stepState(stage);
        const duration = stage.endedAt === undefined
          ? formatRunningDurationMs(Math.max(0, now - (props.ownerClockOffsetMs ?? 0) - stage.startedAt))
          : formatStepDurationMs(stage.endedAt - stage.startedAt);
        return (
          <li
            key={stage.id}
            className={`thread-startup-steps__step thread-startup-steps__step--${state}`}
            data-stage={stage.id}
          >
            <span className="thread-startup-steps__marker" aria-hidden="true">
              {state === "done" ? <CheckIcon size={12} strokeWidth={2.5} />
                : state === "failed" ? <CloseIcon size={12} strokeWidth={2.5} />
                : null}
            </span>
            <span className="thread-startup-steps__label">
              {threadStartupStepLabel(stage, props.backend)}
              {state === "running" && props.cancelling ? " · Cancelling" : null}
            </span>
            <span className="thread-startup-steps__time">{duration}</span>
          </li>
        );
      })}
    </ol>
  );
}
