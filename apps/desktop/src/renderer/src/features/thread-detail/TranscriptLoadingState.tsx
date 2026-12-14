import { useEffect, useState } from "react";
import { ThinkingScanner } from "./ThinkingScanner";

/** A read that finishes inside this window draws nothing at all. */
export const TRANSCRIPT_LOADING_GRACE_MS = 200;
/** From here the source line counts whole seconds. */
export const TRANSCRIPT_LOADING_ELAPSED_MS = 3_000;
/** From here the source is reported as not answering, with Retry. */
export const TRANSCRIPT_LOADING_STALL_MS = 12_000;

export type TranscriptLoadingPhase =
  | { kind: "grace" }
  | { kind: "waiting"; seconds?: number }
  | { kind: "stalled"; seconds: number };

/** What the pane shows `elapsedMs` after a cold open began. */
export function transcriptLoadingPhase(elapsedMs: number): TranscriptLoadingPhase {
  const elapsed = Math.max(0, elapsedMs);
  if (elapsed < TRANSCRIPT_LOADING_GRACE_MS) return { kind: "grace" };
  const seconds = Math.floor(elapsed / 1000);
  if (elapsed >= TRANSCRIPT_LOADING_STALL_MS) return { kind: "stalled", seconds };
  if (elapsed >= TRANSCRIPT_LOADING_ELAPSED_MS) return { kind: "waiting", seconds };
  return { kind: "waiting" };
}

/**
 * Milliseconds until `transcriptLoadingPhase` next returns something
 * different. Before the elapsed count that is the next threshold; after it,
 * the next whole second.
 */
export function transcriptLoadingNextChangeMs(elapsedMs: number): number {
  const elapsed = Math.max(0, elapsedMs);
  if (elapsed < TRANSCRIPT_LOADING_GRACE_MS) return TRANSCRIPT_LOADING_GRACE_MS - elapsed;
  if (elapsed < TRANSCRIPT_LOADING_ELAPSED_MS) return TRANSCRIPT_LOADING_ELAPSED_MS - elapsed;
  return 1000 - (elapsed % 1000);
}

/**
 * The cold-open state of a transcript: nothing during the grace window, then
 * placeholder turns at the bottom of the pane (where the transcript lands) and
 * a status row naming where it is loading from. After the stall threshold the
 * row says the source has not answered and offers Retry.
 */
export function TranscriptLoadingState(props: {
  /** The owning machine for a peer's thread, or the local backend's name. */
  source?: string;
  onRetry?: () => void | Promise<void>;
}) {
  const [startedAt, setStartedAt] = useState(() => performance.now());
  const [now, setNow] = useState(startedAt);
  const elapsed = now - startedAt;
  const phase = transcriptLoadingPhase(elapsed);

  useEffect(() => {
    const timer = window.setTimeout(
      () => setNow(performance.now()),
      transcriptLoadingNextChangeMs(elapsed),
    );
    return () => window.clearTimeout(timer);
  }, [elapsed]);

  if (phase.kind === "grace") {
    return <div className="transcript-loading" aria-busy="true" />;
  }

  const stalled = phase.kind === "stalled";
  const source = props.source ? <span className="transcript-loading__source">{props.source}</span> : null;
  const retry = props.onRetry;
  return (
    <div
      className={`transcript-loading${stalled ? " transcript-loading--stalled" : ""}`}
      aria-busy="true"
    >
      <div className="transcript-loading__ghosts" aria-hidden="true">
        <div className="transcript-loading__user">
          <span className="transcript-loading__bar" />
          <span className="transcript-loading__bar transcript-loading__bar--62" />
        </div>
        <div className="transcript-loading__group">
          <span className="transcript-loading__chevron" />
          <span className="transcript-loading__bar transcript-loading__bar--label" />
        </div>
        <div className="transcript-loading__assistant">
          <span className="transcript-loading__bar transcript-loading__bar--94" />
          <span className="transcript-loading__bar transcript-loading__bar--86" />
          <span className="transcript-loading__bar transcript-loading__bar--58" />
        </div>
        <div className="transcript-loading__user transcript-loading__user--short">
          <span className="transcript-loading__bar" />
        </div>
        <div className="transcript-loading__assistant">
          <span className="transcript-loading__bar transcript-loading__bar--78" />
          <span className="transcript-loading__bar transcript-loading__bar--40" />
        </div>
      </div>
      <div className="transcript-list__pending transcript-loading__status" role="status">
        <ThinkingScanner />
        <span>
          {stalled
            ? source ? <>{source} hasn&rsquo;t answered</> : "No answer yet"
            : source ? <>Loading from {source}</> : "Loading"}
        </span>
        {phase.seconds !== undefined ? (
          // Hidden from the live region so it is not re-announced every second.
          <span className="transcript-loading__elapsed" aria-hidden="true">{phase.seconds}s</span>
        ) : null}
        {stalled && retry ? (
          <button
            className="button button--ghost transcript-loading__retry"
            type="button"
            onClick={() => {
              // Restart the clock past the grace window: the placeholders are
              // already on screen, so they stay rather than blinking out.
              const restartedNow = performance.now();
              setStartedAt(restartedNow - TRANSCRIPT_LOADING_GRACE_MS);
              setNow(restartedNow);
              // A failed read reports itself through the transcript's error
              // state; this only keeps a rejection from going unhandled.
              void Promise.resolve(retry()).catch((error: unknown) => {
                console.warn("Retrying the transcript read failed.", error);
              });
            }}
          >
            Retry
          </button>
        ) : null}
      </div>
    </div>
  );
}
