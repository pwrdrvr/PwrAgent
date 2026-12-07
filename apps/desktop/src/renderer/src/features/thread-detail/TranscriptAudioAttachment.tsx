import { useRef, useState } from "react";
import type { AppServerThreadFilePart } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopApi } from "../../lib/desktop-api";

function playableAudioUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (/^data:audio\/[\w.+-]+;base64,/iu.test(value)) return value;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? value : undefined;
  } catch {
    return undefined;
  }
}

export function TranscriptAudioAttachment({ part, read }: {
  part: AppServerThreadFilePart;
  read?: DesktopApi["readTranscriptAudio"];
}) {
  const player = useRef<HTMLAudioElement>(null);
  const [state, setState] = useState<"idle" | "loading" | "playing" | "failed">("idle");
  const url = playableAudioUrl(part.audio?.url);
  const canPlay = Boolean(url || (part.path && read));
  const unavailable = !canPlay || state === "failed";
  async function toggle() {
    const audio = player.current;
    if (!audio) return;
    if (!audio.paused) {
      audio.pause();
      return;
    }
    setState("loading");
    try {
      if (!audio.getAttribute("src")) {
        const source = url ?? (read && part.path ? playableAudioUrl(await read({ path: part.path })) : undefined);
        if (player.current !== audio) return;
        if (!source) throw new Error("Audio unavailable");
        audio.src = source;
      }
      await audio.play();
    } catch {
      if (player.current === audio) setState("failed");
    }
  }
  return (
    <div className="transcript-message__file-chip">
      <span className="transcript-message__file-badge">Audio</span>
      <span className="transcript-message__file-copy">
        <span className="transcript-message__file-name">{part.name}</span>
        {unavailable ? <span className="transcript-message__file-meta" role="status">
          {part.audio?.fileId && !url && !part.path
            ? `Playback unavailable · File ID ${part.audio.fileId}`
            : "Playback unavailable"}
        </span> : null}
      </span>
      {!unavailable ? <button type="button" className="button button--subtle" disabled={state === "loading"}
        onClick={() => void toggle()}>
        {state === "playing" ? "Pause audio" : state === "loading" ? "Loading audio…" : "Play audio"}
      </button> : null}
      <audio ref={player} preload="none" onPlaying={() => setState("playing")}
        onPause={() => setState("idle")} onEnded={() => setState("idle")} onError={() => setState("failed")} />
    </div>
  );
}
