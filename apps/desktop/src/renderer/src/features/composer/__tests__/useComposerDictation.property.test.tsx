import { act, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { DictationEvent } from "../../../../../shared/audio-transcription";
import { startDictationCapture } from "../dictation-capture";
import {
  LIVE_MICROPHONE_PEAK,
  NO_SPEECH_NOTICE,
  NO_SPEECH_NOTICE_MS,
  READY_TONE_FALLBACK_BATCHES,
  READY_TONE_LIVE_BATCHES,
  useComposerDictation,
  type ScheduleDictationTimer,
} from "../useComposerDictation";

vi.mock("../dictation-capture", () => ({ startDictationCapture: vi.fn() }));

const HELD_BATCHES = 20;

type Step = "provider opens" | "provider ready" | "microphone opens" | "audio" | "silent audio";

// The operator is told "Listening" only when the provider accepts audio AND
// the microphone has delivered some. The ready tone means "speak now": it
// plays once listening and the microphone has carried signal for a few
// batches, never while a Bluetooth headset's microphone still delivers the
// digital silence of its profile switch, unless that silence outlasts the
// fallback. Audio captured
// while the provider was still connecting is not lost: the newest two seconds
// reach the provider first, in order, followed by everything captured after.
it("announces listening exactly when the provider and a delivering microphone are both ready", async () => {
  await fc.assert(fc.asyncProperty(
    // A slow provider: the microphone runs for up to four seconds before the
    // session is ready, which pushes held audio past its two-second window.
    fc.array(
      fc.constantFrom<Step>("provider opens", "microphone opens", "audio", "audio", "silent audio", "silent audio"),
      { maxLength: 40, size: "max" },
    ),
    fc.array(
      fc.constantFrom<Step>("provider opens", "provider ready", "microphone opens", "audio", "silent audio"),
      { maxLength: 30, size: "max" },
    ),
    async (connecting, rest) => {
      const steps = [...connecting, ...rest];
      const ready = Promise.withResolvers<void>();
      const opened = Promise.withResolvers<{ finish: () => Promise<void>; playReadyTone: () => void }>();
      const playReadyTone = vi.fn();
      let onAudio: ((pcm: Uint8Array) => void) | undefined;
      let receive: ((event: DictationEvent) => void) | undefined;
      vi.mocked(startDictationCapture).mockReset().mockImplementation(async (_signal, audio) => {
        onAudio = audio;
        return await opened.promise;
      });
      const sent: number[] = [];
      const batches = new Map<Uint8Array, number>();
      const api = {
        start: vi.fn(async (_id: string) => await ready.promise),
        audio: vi.fn(async (_id: string, pcm: Uint8Array) => { sent.push(batches.get(pcm) ?? -1); }),
        finish: vi.fn(async () => ""),
        cancel: vi.fn(async () => {}),
        onEvent: (listener: (event: DictationEvent) => void) => {
          receive = listener;
          return () => {};
        },
      };
      const hook = renderHook(() => useComposerDictation(api, "scope", () => true));
      try {
        await act(async () => { void hook.result.current.toggle(); });

        const done = { providerReady: false, microphoneOpen: false, audio: false };
        const beforeReady: number[] = [];
        const afterReady: number[] = [];
        let delivered = 0;
        let live = 0;
        for (const step of steps) {
          await act(async () => {
            if (step === "provider opens") {
              receive?.({ id: api.start.mock.calls[0][0], kind: "connecting" });
            } else if (step === "provider ready") {
              done.providerReady = true;
              ready.resolve();
            } else if (step === "microphone opens" && onAudio) {
              done.microphoneOpen = true;
              opened.resolve({ finish: async () => {}, playReadyTone });
            } else if ((step === "audio" || step === "silent audio") && onAudio) {
              // The microphone cannot deliver before capture was requested.
              done.audio = true;
              delivered++;
              // One PCM16 sample on either side of the signal threshold.
              const peak = step === "audio" ? LIVE_MICROPHONE_PEAK : LIVE_MICROPHONE_PEAK - 1;
              if (live || step === "audio") live++;
              const pcm = new Uint8Array([peak, 0]);
              batches.set(pcm, delivered);
              (done.providerReady ? afterReady : beforeReady).push(delivered);
              onAudio(pcm);
            }
          });
          // Capture is requested when the provider opens or becomes ready.
          const listening = done.providerReady && done.microphoneOpen && done.audio;
          expect(hook.result.current.phase).toBe(listening ? "listening" : "connecting");
          const settled = live >= READY_TONE_LIVE_BATCHES || delivered >= READY_TONE_FALLBACK_BATCHES;
          expect(playReadyTone).toHaveBeenCalledTimes(listening && settled ? 1 : 0);
        }
        await act(async () => {});
        expect(sent).toEqual(done.providerReady ? [...beforeReady.slice(-HELD_BATCHES), ...afterReady] : []);
      } finally {
        hook.unmount();
      }
    },
  ), {
    numRuns: 40,
    examples: [
      // An on-device provider is ready as soon as the microphone delivers its
      // first batch; the tone used to play then, inside a headset's route switch.
      [[], ["provider opens", "audio", "microphone opens", "provider ready"]],
      // Measured on AirPods: 1.5 s of silence before the call link carries
      // signal. A tone after half a second of any audio was still lost.
      [
        ["provider opens", "microphone opens", ...Array<Step>(15).fill("silent audio")],
        ["provider ready", "audio", "audio", "audio", "audio", "audio"],
      ],
    ],
  });
});

it("tracks committed delta and replaceable volatile tail accurately across mixed events", async () => {
  type StreamEvent =
    | { kind: "delta"; text: string }
    | { kind: "volatile"; text: string }
    | { kind: "preview"; text: string };
  await fc.assert(fc.asyncProperty(
    fc.array(
      fc.oneof(
        fc.record({ kind: fc.constant("delta" as const), text: fc.string({ minLength: 1, maxLength: 16 }) }),
        fc.record({ kind: fc.constant("volatile" as const), text: fc.string({ maxLength: 16 }) }),
        fc.record({ kind: fc.constant("preview" as const), text: fc.string({ minLength: 1, maxLength: 20 }) }),
      ),
      { minLength: 1, maxLength: 12 },
    ),
    async (events: StreamEvent[]) => {
      const ready = Promise.withResolvers<void>();
      let receive: ((event: DictationEvent) => void) | undefined;
      vi.mocked(startDictationCapture).mockReset().mockImplementation(async (_signal, onAudio) => {
        onAudio(new Uint8Array([1, 0]));
        return { finish: async () => {}, playReadyTone: vi.fn() };
      });
      const api = {
        start: vi.fn(async (_id: string) => await ready.promise),
        audio: vi.fn(async () => {}),
        finish: vi.fn(async () => ""),
        cancel: vi.fn(async () => {}),
        onEvent: (listener: (event: DictationEvent) => void) => {
          receive = listener;
          return () => {};
        },
      };
      const hook = renderHook(() => useComposerDictation(api, "scope", () => true));
      try {
        await act(async () => { void hook.result.current.toggle(); });
        const id = api.start.mock.calls[0][0];
        await act(async () => {
          receive?.({ id, kind: "connecting", provider: "apple" });
          ready.resolve();
        });
        expect(hook.result.current.provider).toBe("apple");
        let committed = "";
        let volatile = "";
        for (const ev of events) {
          await act(async () => {
            receive?.({ id, ...ev });
          });
          if (ev.kind === "delta") {
            committed += ev.text;
            volatile = "";
          } else if (ev.kind === "volatile") {
            volatile = ev.text;
          } else {
            committed = ev.text;
            volatile = "";
          }
          expect(hook.result.current.text).toBe(`${committed}${volatile}`);
        }
      } finally {
        hook.unmount();
      }
    },
  ), { numRuns: 5 });
});

// "No speech was transcribed." is a notice: it leaves after a few seconds on
// its own. Every other error stays until the operator acts, and nothing the
// notice's timer does may erase what replaced the notice. The model is the
// notice the operator should see: what the last dictation left, unless a
// thread switch or a cancel cleared it, and the empty-dictation notice only
// until NO_SPEECH_NOTICE_MS after it appeared.
type NoticeCommand =
  | { kind: "empty dictation" | "spoken dictation" | "failed dictation" | "cancelled dictation" }
  | { kind: "switch thread" | "rerender" }
  | { kind: "wait"; ms: number };

const PROVIDER_ERROR = "OpenAI closed the transcription session.";

function manualClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const schedule: ScheduleDictationTimer = (run, ms) => {
    const id = ++nextId;
    timers.set(id, { at: now + ms, run });
    return () => { timers.delete(id); };
  };
  const advance = (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...timers].filter(([, timer]) => timer.at <= end).sort(([a, x], [b, y]) => x.at - y.at || a - b)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].run();
    }
    now = end;
  };
  return { schedule, advance, now: () => now };
}

async function replayNoticeCommands(commands: NoticeCommand[]): Promise<void> {
  vi.mocked(startDictationCapture).mockReset().mockImplementation(async (_signal, onAudio) => {
    onAudio(new Uint8Array([1, 0]));
    return { finish: async () => {}, playReadyTone: vi.fn() };
  });
  let receive: ((event: DictationEvent) => void) | undefined;
  let transcript = "";
  const api = {
    start: vi.fn(async (_id: string) => {}),
    audio: vi.fn(async () => {}),
    finish: vi.fn(async () => transcript),
    cancel: vi.fn(async () => {}),
    onEvent: (listener: (event: DictationEvent) => void) => {
      receive = listener;
      return () => {};
    },
  };
  const clock = manualClock();
  // A new scheduler on every render, as an inline caller would pass: a
  // rerender must not restart the notice's time.
  const hook = renderHook(
    ({ scope }) => useComposerDictation(api, scope, () => true, (run, ms) => clock.schedule(run, ms)),
    { initialProps: { scope: "thread-1" } },
  );
  let scope = 1;
  let notice: { text: string; until?: number } | undefined;
  const startListening = async () => {
    await act(async () => { void hook.result.current.toggle(); });
    expect(hook.result.current.phase).toBe("listening");
  };
  try {
    for (const [step, command] of commands.entries()) {
      if (command.kind === "wait") {
        await act(async () => { clock.advance(command.ms); });
      } else if (command.kind === "switch thread") {
        scope++;
        hook.rerender({ scope: `thread-${scope}` });
        notice = undefined;
      } else if (command.kind === "rerender") {
        hook.rerender({ scope: `thread-${scope}` });
      } else if (command.kind === "cancelled dictation") {
        await startListening();
        await act(async () => { hook.result.current.cancel(); });
        notice = undefined;
      } else if (command.kind === "failed dictation") {
        await startListening();
        const id = api.start.mock.lastCall![0];
        await act(async () => { receive?.({ id, kind: "error", message: PROVIDER_ERROR }); });
        notice = { text: PROVIDER_ERROR };
      } else {
        transcript = command.kind === "spoken dictation" ? "hello" : "";
        await startListening();
        await act(async () => { await hook.result.current.toggle(); });
        notice = transcript ? undefined : { text: NO_SPEECH_NOTICE, until: clock.now() + NO_SPEECH_NOTICE_MS };
      }
      if (notice?.until !== undefined && clock.now() >= notice.until) notice = undefined;
      expect({ step, phase: hook.result.current.phase, error: hook.result.current.error })
        .toEqual({ step, phase: "idle", error: notice?.text });
    }
  } finally {
    hook.unmount();
  }
}

const noticeCommand: fc.Arbitrary<NoticeCommand> = fc.oneof(
  fc.record({
    kind: fc.constantFrom(
      "empty dictation" as const,
      "spoken dictation" as const,
      "failed dictation" as const,
      "cancelled dictation" as const,
      "switch thread" as const,
      "rerender" as const,
    ),
  }),
  // Waits around the notice's lifetime, so runs land on both sides of it.
  fc.record({
    kind: fc.constant("wait" as const),
    ms: fc.oneof(
      fc.integer({ min: 0, max: NO_SPEECH_NOTICE_MS + 1_000 }),
      fc.constantFrom(NO_SPEECH_NOTICE_MS - 1, NO_SPEECH_NOTICE_MS),
    ),
  }),
);

it("dismisses the empty-dictation notice after its time, never leaving it forever", () =>
  replayNoticeCommands([{ kind: "empty dictation" }, { kind: "wait", ms: NO_SPEECH_NOTICE_MS }]));

it("keeps an error that replaced the notice past the notice's time", () =>
  replayNoticeCommands([
    { kind: "empty dictation" },
    { kind: "wait", ms: 1_000 },
    { kind: "failed dictation" },
    { kind: "wait", ms: NO_SPEECH_NOTICE_MS },
  ]));

it("dismisses the notice on time while the composer rerenders", () =>
  replayNoticeCommands([
    { kind: "empty dictation" },
    { kind: "wait", ms: NO_SPEECH_NOTICE_MS - 1_000 },
    { kind: "rerender" },
    { kind: "wait", ms: 1_000 },
  ]));

it("gives a repeated notice its full time", () =>
  replayNoticeCommands([
    { kind: "empty dictation" },
    { kind: "wait", ms: NO_SPEECH_NOTICE_MS - 1_000 },
    { kind: "empty dictation" },
    { kind: "wait", ms: NO_SPEECH_NOTICE_MS - 1 },
  ]));

it("shows the empty-dictation notice only for its time, whatever follows it", async () => {
  await fc.assert(fc.asyncProperty(
    fc.array(noticeCommand, { minLength: 1, maxLength: 12 }),
    replayNoticeCommands,
  ), { numRuns: 5 });
});
