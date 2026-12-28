import type { DesktopApi } from "../../lib/desktop-api";
import type { TranscriptReadFailure } from "../../lib/transcript-read-failure";
import { TranscriptCopyButton } from "./TranscriptCopyButton";

export function TranscriptError(props: {
  desktopApi?: Pick<DesktopApi, "copyText">;
  text: string | TranscriptReadFailure;
}) {
  const failure = typeof props.text === "string" ? undefined : props.text;
  return (
    <div className={failure ? "transcript-error transcript-error--read" : "transcript-error"}>
      <span className="transcript-error__text" role={failure ? "alert" : undefined}>
        {typeof props.text === "string" ? props.text : props.text.message}
      </span>
      {failure?.retry && (
        <button type="button" className="button button--ghost transcript-loading__retry"
          onClick={() => { void failure.retry?.(); }}>Retry</button>
      )}
      <TranscriptCopyButton
        className="transcript-copy-button--error"
        copiedLabel="Copied error"
        desktopApi={props.desktopApi}
        label="Copy error"
        text={typeof props.text === "string" ? props.text : props.text.diagnostic}
      />
    </div>
  );
}
