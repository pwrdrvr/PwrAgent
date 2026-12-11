import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ActiveDictationProvider, DictationApi } from "../../../../shared/audio-transcription";
import { startDictationCapture } from "./dictation-capture";

export type ComposerDictationView = {
  phase: "idle" | "connecting" | "listening" | "finishing";
  provider?: ActiveDictationProvider;
  /** The transcript of the dictation in progress. */
  text?: string;
  error?: string;
};
export type DictationLevelListener = (level: number) => void;
type Recording = {
  id: string;
  abort: AbortController;
  unsubscribe?: () => void;
  captureStarted: boolean;
  capture?: Awaited<ReturnType<typeof startDictationCapture>>;
  // The provider session accepts audio.
  apiReady: boolean;
  // The microphone has delivered audio, not merely been opened.
  microphoneLive: boolean;
  // Audio batches the microphone has delivered, and those since it first
  // carried signal.
  delivered: number;
  live: number;
  toned: boolean;
  // Audio captured before the provider session was ready.
  held: Uint8Array[];
  flushingHeld: boolean;
  silence?: ReturnType<typeof setTimeout>;
  inFlight: Promise<void>;
  queued: number;
  announced: boolean;
  finishing: boolean;
  committed: string;
  volatile: string;
};

const MAX_AUDIO_BATCHES = 10;
// Two seconds of 100 ms batches: enough to keep the first words spoken while
// the provider session finishes connecting, small enough to send in one burst.
const MAX_HELD_BATCHES = 20;
const MICROPHONE_SILENT_MS = 5_000;
// Opening a Bluetooth headset's microphone (AirPods) moves the headset from
// its playback profile to its call profile. Measured on AirPods, the
// microphone delivers digital silence (peaks of 0-10) for about 1.5 s until
// the call link is up, then a burst that decays to a noise floor of 30-70;
// a tone played before then is lost, and speech is not captured. The ready
// tone means "speak now", so it waits for signal, then for the burst to pass.
export const LIVE_MICROPHONE_PEAK = 20;
export const READY_TONE_LIVE_BATCHES = 4;
// A microphone whose noise floor sits under the threshold still gets a tone.
export const READY_TONE_FALLBACK_BATCHES = 30;
export const NO_SPEECH_NOTICE = "No speech was transcribed.";
export const NO_SPEECH_NOTICE_MS = 4_000;
// The transcript is held in the band, where the operator can add, copy or
// discard it.
export const DRAFT_UNAVAILABLE_ERROR = "The draft is unavailable. Your transcript is held below.";

/** Runs `run` after `ms` unless the returned function cancels it first. */
export type ScheduleDictationTimer = (run: () => void, ms: number) => () => void;

const scheduleTimer: ScheduleDictationTimer = (run, ms) => {
  const timer = setTimeout(run, ms);
  return () => clearTimeout(timer);
};

export function useComposerDictation(
  api: DictationApi | undefined,
  scope: string,
  insert: (text: string) => boolean,
  schedule: ScheduleDictationTimer = scheduleTimer,
) {
  const [view, setView] = useState<ComposerDictationView>({ phase: "idle" });
  // Transcripts the draft did not take, by composer scope. Each stays until
  // the operator adds it to the draft or discards it: a new dictation or a
  // visit to another thread leaves it in place.
  const [heldByScope, setHeldByScope] = useState<ReadonlyMap<string, string>>(() => new Map());
  const held = heldByScope.get(scope);
  const hold = (heldScope: string, text: string) => setHeldByScope((map) => {
    const next = new Map(map);
    const earlier = map.get(heldScope);
    next.set(heldScope, earlier ? `${earlier}\n\n${text}` : text);
    return next;
  });
  const recording = useRef<Recording>(undefined);
  const latest = useRef({ scope, insert });
  latest.current = { scope, insert };
  // The input level changes ten times a second; listeners draw it without
  // rendering the composer.
  const levelListeners = useRef(new Set<DictationLevelListener>());
  const onLevel = useCallback((listener: DictationLevelListener) => {
    levelListeners.current.add(listener);
    return () => { levelListeners.current.delete(listener); };
  }, []);

  // Revoke capture in the same commit that hides or replaces its controls.
  useLayoutEffect(() => {
    setView({ phase: "idle" });
    return () => {
      const active = recording.current;
      if (!active) return;
      recording.current = undefined;
      stopRecording(api, active);
    };
  }, [api, scope]);

  // An empty dictation is information, not a fault, so its notice leaves on
  // its own. The other errors stay until the operator acts: they say what to
  // fix, or that a transcript is held. Keyed on the view itself, so anything
  // that replaces the notice first (a new dictation, an error, another
  // thread) cancels the dismissal instead of being erased by it. A render
  // alone never restarts the timer, whatever `schedule` the caller passes.
  const latestSchedule = useRef(schedule);
  latestSchedule.current = schedule;
  useEffect(() => {
    if (view.phase !== "idle" || view.error !== NO_SPEECH_NOTICE || view.text) return;
    return latestSchedule.current(
      () => setView((state) => (state === view ? { phase: "idle" } : state)),
      NO_SPEECH_NOTICE_MS,
    );
  }, [view]);

  async function toggle(): Promise<void> {
    if (!api) return;
    const previous = recording.current;
    const isCurrent = (current: Recording) => recording.current === current && latest.current.scope === scope;
    const release = (current: Recording) => {
      if (recording.current === current) recording.current = undefined;
      stopRecording(api, current);
    };
    // The words heard before a failure are held, not lost.
    const fail = (current: Recording, error: string) => {
      if (!isCurrent(current)) return;
      release(current);
      const text = `${current.committed}${current.volatile}`;
      if (text) hold(scope, text);
      setView((state) => ({ ...state, phase: "idle", text: undefined, error }));
    };

    if (previous) {
      if (previous.finishing) return;
      if (!previous.capture || !previous.apiReady || !previous.microphoneLive) {
        release(previous);
        setView({ phase: "idle" });
        return;
      }
      previous.finishing = true;
      setView((state) => ({ ...state, phase: "finishing" }));
      try {
        await previous.capture.finish();
        await previous.inFlight;
        if (!isCurrent(previous)) return;
        const text = await api.finish(previous.id);
        if (!isCurrent(previous)) return;
        release(previous);
        if (text && !latest.current.insert(text)) {
          hold(scope, text);
          setView({ phase: "idle", error: DRAFT_UNAVAILABLE_ERROR });
        } else {
          setView(text ? { phase: "idle" } : { phase: "idle", error: NO_SPEECH_NOTICE });
        }
      } catch (error) {
        fail(previous, dictationError(error));
      }
      return;
    }

    const current: Recording = {
      id: crypto.randomUUID(),
      abort: new AbortController(),
      captureStarted: false,
      apiReady: false,
      microphoneLive: false,
      delivered: 0,
      live: 0,
      toned: false,
      held: [],
      flushingHeld: false,
      inFlight: Promise.resolve(),
      queued: 0,
      announced: false,
      finishing: false,
      committed: "",
      volatile: "",
    };
    recording.current = current;
    setView({ phase: "connecting" });

    const send = (work: () => Promise<void>) => {
      current.queued++;
      current.inFlight = current.inFlight.then(async () => {
        if (isCurrent(current)) await work();
      }).catch((error: unknown) => fail(current, dictationError(error))).finally(() => {
        current.queued--;
      });
    };
    // Listening is announced only once both halves work: the provider accepts
    // audio and the microphone is delivering it. The tone follows once the
    // microphone carries signal.
    const announceListening = () => {
      if (!isCurrent(current) || current.finishing) return;
      if (!current.capture || !current.apiReady || !current.microphoneLive) return;
      if (!current.announced) {
        current.announced = true;
        setView((state) => ({ ...state, phase: "listening" }));
      }
      const settled = current.live >= READY_TONE_LIVE_BATCHES
        || current.delivered >= READY_TONE_FALLBACK_BATCHES;
      if (!current.toned && settled) {
        current.toned = true;
        current.capture.playReadyTone();
      }
    };
    const startCapture = async () => {
      if (current.captureStarted) return;
      current.captureStarted = true;
      try {
        const capture = await startDictationCapture(current.abort.signal, (pcm) => {
          if (!isCurrent(current)) return;
          const peak = peakOf(pcm);
          publishLevel(levelListeners.current, peak);
          current.microphoneLive = true;
          current.delivered++;
          if (current.live || peak >= LIVE_MICROPHONE_PEAK) current.live++;
          clearTimeout(current.silence);
          if (!current.apiReady) {
            current.held.push(pcm);
            if (current.held.length > MAX_HELD_BATCHES) current.held.shift();
            return;
          }
          // Live audio queues behind the held audio while that is sent, which
          // is not the provider falling behind.
          if (!current.flushingHeld && current.queued >= MAX_AUDIO_BATCHES) {
            fail(current, "Live transcription could not keep up with the microphone.");
            return;
          }
          send(() => api.audio(current.id, pcm));
          announceListening();
        }, () => fail(current, "The microphone stopped."));
        if (!isCurrent(current)) return;
        current.capture = capture;
        if (!current.microphoneLive) {
          current.silence = setTimeout(
            () => fail(current, "The microphone is not delivering audio. Check the input device in system settings."),
            MICROPHONE_SILENT_MS,
          );
        }
        announceListening();
      } catch (error) {
        fail(current, dictationError(error));
      }
    };
    current.unsubscribe = api.onEvent((event) => {
      if (event.id !== current.id || !isCurrent(current)) return;
      if (event.kind === "error") fail(current, event.message);
      else if (event.kind === "connecting") {
        if (event.provider) setView((state) => ({ ...state, provider: event.provider }));
        void startCapture();
      } else if (event.kind === "volatile") {
        current.volatile = event.text;
        setView((state) => ({ ...state, text: `${current.committed}${current.volatile}` }));
      } else if (event.kind === "preview") {
        current.committed = event.text;
        current.volatile = "";
        setView((state) => ({ ...state, text: event.text }));
      } else {
        current.committed += event.text;
        current.volatile = "";
        setView((state) => ({ ...state, text: current.committed }));
      }
    });

    try {
      await api.start(current.id);
      if (!isCurrent(current)) return;
      current.apiReady = true;
      const held = current.held.splice(0);
      if (held.length) {
        current.flushingHeld = true;
        send(async () => {
          try {
            for (const pcm of held) {
              if (!isCurrent(current)) return;
              await api.audio(current.id, pcm);
            }
          } finally {
            current.flushingHeld = false;
          }
        });
      }
      void startCapture();
      announceListening();
    } catch (error) {
      fail(current, dictationError(error));
    }
  }

  /** Stops capture and discards the transcript, in any live phase. */
  function cancel(): void {
    const active = recording.current;
    if (!active) return;
    recording.current = undefined;
    stopRecording(api, active);
    setView({ phase: "idle" });
  }

  /** Clears a reported failure; a held transcript stays until it is added or discarded. */
  function dismissError(): void {
    setView((state) => (state.error ? { ...state, error: undefined } : state));
  }

  /**
   * Drops this scope's held transcript, unless more was held since the
   * operator saw it. The failure that said it was held goes with it; any
   * other failure, such as a stopped microphone, stays.
   */
  function releaseHeld(text: string): void {
    if (heldByScope.get(scope) !== text) return;
    setHeldByScope((map) => {
      if (map.get(scope) !== text) return map;
      const next = new Map(map);
      next.delete(scope);
      return next;
    });
    setView((state) => (state.error === DRAFT_UNAVAILABLE_ERROR ? { ...state, error: undefined } : state));
  }

  /** Adds the held transcript to the draft; it stays held while the draft refuses it. */
  function addToDraft(): void {
    if (held && latest.current.insert(held)) releaseHeld(held);
  }

  function discardTranscript(): void {
    if (held) releaseHeld(held);
  }

  return { ...view, held, toggle, cancel, dismissError, addToDraft, discardTranscript, onLevel };
}

function stopRecording(api: DictationApi | undefined, active: Recording): void {
  clearTimeout(active.silence);
  active.unsubscribe?.();
  active.abort.abort();
  void api?.cancel(active.id).catch(() => undefined);
}

function peakOf(pcm: Uint8Array): number {
  const samples = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength - pcm.byteLength % 2);
  let peak = 0;
  for (let offset = 0; offset < samples.byteLength; offset += 2) {
    peak = Math.max(peak, Math.abs(samples.getInt16(offset, true)));
  }
  return peak;
}

function publishLevel(listeners: Set<DictationLevelListener>, peak: number): void {
  if (!listeners.size) return;
  // Speech peaks sit well below full scale; the square root keeps quiet
  // speech visible.
  const level = Math.min(1, Math.sqrt(peak / 32768));
  for (const listener of listeners) listener(level);
}

function dictationError(error: unknown): string {
  if (!(error instanceof Error)) return "Could not start dictation.";
  if (error.name === "NotAllowedError") return "Allow microphone access to dictate.";
  if (error.name === "NotFoundError") return "PwrAgent could not find a microphone.";
  // Electron adds an invocation prefix to errors it passes back from main.
  return error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}
