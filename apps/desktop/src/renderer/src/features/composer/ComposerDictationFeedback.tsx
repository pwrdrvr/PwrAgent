import { useEffect, useLayoutEffect, useRef } from "react";
import { MicIcon } from "../../icons";
import type { DesktopApi } from "../../lib/desktop-api";
import { TranscriptCopyButton } from "../thread-detail/TranscriptCopyButton";
import {
  DICTATION_PRICE,
  type ActiveDictationProvider,
} from "../../../../shared/audio-transcription";
import {
  NO_SPEECH_NOTICE,
  type ComposerDictationView,
  type DictationLevelListener,
} from "./useComposerDictation";

export function describeComposerDictationControl(
  phase: ComposerDictationView["phase"],
  provider: ActiveDictationProvider | undefined,
): { label: string; tooltip: string } {
  const idleLabel = provider === "apple"
    ? "Dictate on-device"
    : "Dictate with OpenAI";
  const label = phase === "idle" ? idleLabel
    : phase === "connecting" ? "Cancel dictation"
      : phase === "listening" ? "Stop dictation"
        : "Finishing dictation";
  const tooltip = phase === "idle"
    ? (provider === "apple"
      ? "Dictate on-device · Free, local"
      : `Dictate with OpenAI · ${DICTATION_PRICE}`)
    : label;
  return { label, tooltip };
}

export function ComposerDictationButton(props: {
  phase: ComposerDictationView["phase"];
  label: string;
  tooltip: string;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`composer__toggle tooltip-target${props.phase === "idle" ? "" : " is-active"}`}
      aria-label={props.label}
      data-tooltip={props.tooltip}
      disabled={props.disabled}
      onClick={props.onClick}
    >
      <MicIcon size={15} aria-hidden="true" />
    </button>
  );
}

type LevelSource = (listener: DictationLevelListener) => () => void;

// Draws the microphone level straight to the element: it changes ten times a
// second, which must not render the composer.
function InputLevel({ onLevel }: { onLevel: LevelSource }) {
  const fill = useRef<HTMLSpanElement>(null);
  useEffect(() => onLevel((level) => {
    fill.current?.style.setProperty("--dictation-level", level.toFixed(2));
  }), [onLevel]);
  return (
    <span className="composer__dictation-level" aria-hidden="true">
      <span ref={fill} />
    </span>
  );
}

function TranscriptPreview({ text, label }: { text: string; label: string }) {
  const preview = useRef<HTMLDivElement>(null);
  const following = useRef(true);

  useLayoutEffect(() => {
    const element = preview.current;
    if (element && following.current) {
      element.scrollTop = Math.max(0, element.scrollHeight - element.clientHeight);
    }
  }, [text]);

  return (
    <div
      ref={preview}
      className="composer__meta composer__dictation-preview"
      role="region"
      aria-label={label}
      tabIndex={0}
      onScroll={({ currentTarget }) => {
        const { scrollTop, scrollHeight, clientHeight } = currentTarget;
        // scrollTop can be fractional even when the other measurements are integers.
        following.current = scrollHeight - clientHeight - scrollTop <= 1;
      }}
    >
      {text}
    </div>
  );
}

export type HeldTranscriptProps = {
  text: string;
  // False while the draft still refuses text, as during a fork.
  canAddToDraft: boolean;
  onAddToDraft: () => void;
  onDiscard: () => void;
  desktopApi?: Pick<DesktopApi, "copyText" | "copyRichText">;
};

// A transcript the draft did not take: a band row in the error row's family,
// kept until the operator adds it to the draft or discards it.
function HeldTranscript({ held }: { held: HeldTranscriptProps }) {
  return (
    <div
      className="composer__queued composer__queued--env-action composer-error-row composer__dictation-held"
      role="group"
      aria-label="Held transcript"
    >
      <div className="composer-error-row__header composer__queued-env-action-header">
        <div className="composer__queued-env-action-summary composer-error-row__toggle">
          <span className="composer__queued-env-action-chevron" aria-hidden="true" data-inert="true" />
          <span className="composer__queued-env-action-summary-text">
            <span className="composer__queued-label">Transcript</span>
            <span className="composer__queued-text">Not added to the draft</span>
          </span>
        </div>
        <span className="composer__queued-env-action-actions">
          <button
            className="composer__secondary-action composer__dictation-held-add"
            type="button"
            disabled={!held.canAddToDraft}
            onClick={held.onAddToDraft}
          >
            Add to draft
          </button>
          <TranscriptCopyButton
            className="transcript-copy-button--composer-error"
            copiedLabel="Copied transcript"
            desktopApi={held.desktopApi}
            label="Copy transcript"
            text={held.text}
          />
          <button
            className="composer__secondary-action composer__queued-env-action-dismiss"
            type="button"
            onClick={held.onDiscard}
          >
            Discard
          </button>
        </span>
      </div>
      <div className="composer__queued-env-action-body">
        <TranscriptPreview text={held.text} label="Transcript" />
      </div>
    </div>
  );
}

export function ComposerDictationFeedback({ phase, provider, text, error, onLevel, held }: ComposerDictationView & {
  onLevel: LevelSource;
  /** A transcript the draft did not take; a new dictation runs beneath it. */
  held?: HeldTranscriptProps;
}) {
  const heldRow = held ? <HeldTranscript held={held} /> : null;
  // A failure shows in the error rail, so it alone must not leave an empty
  // wrapper in the band, where it would still take a band gap.
  const notice = error === NO_SPEECH_NOTICE ? error : undefined;
  if (phase === "idle" && !text && !notice) return heldRow;
  const connectingLabel = provider === "apple"
    ? "Starting on-device dictation and the microphone…"
    : "Connecting to OpenAI and the microphone…";
  return (
    <>
      {heldRow}
      <div className="composer__dictation-feedback">
        {/* Only the no-speech notice: it is information, not a fault. Failures
            go to the composer's error rail with the other action errors. */}
        {notice ? <p className="composer__meta" role="status">{notice}</p> : null}
        {phase !== "idle" ? (
          <p className="composer__meta composer__dictation-status" aria-live="polite">
            {phase === "listening" ? <InputLevel onLevel={onLevel} /> : null}
            {phase === "connecting" ? connectingLabel
              : phase === "listening" ? "Listening… Enter adds this to the draft. Esc cancels."
                : "Finalizing transcript…"}
          </p>
        ) : null}
        {text ? <TranscriptPreview text={text} label="Live transcript" /> : null}
      </div>
    </>
  );
}
