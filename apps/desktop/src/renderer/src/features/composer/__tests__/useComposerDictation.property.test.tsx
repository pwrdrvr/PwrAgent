import { act, renderHook } from "@testing-library/react";
import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { DictationEvent } from "../../../../../shared/audio-transcription";
import { startDictationCapture } from "../dictation-capture";
import { READY_TONE_SETTLE_BATCHES, useComposerDictation } from "../useComposerDictation";

vi.mock("../dictation-capture", () => ({ startDictationCapture: vi.fn() }));

const HELD_BATCHES = 20;

type Step = "provider opens" | "provider ready" | "microphone opens" | "audio";

// The operator is told "Listening" only when the provider accepts audio AND
// the microphone has delivered some. The ready tone plays once listening and
// the microphone has delivered enough audio for a Bluetooth headset's audio
// route to settle; a fast provider must not play it into that gap. Audio captured
// while the provider was still connecting is not lost: the newest two seconds
// reach the provider first, in order, followed by everything captured after.
it("announces listening exactly when the provider and a delivering microphone are both ready", async () => {
  await fc.assert(fc.asyncProperty(
    // A slow provider: the microphone runs for up to four seconds before the
    // session is ready, which pushes held audio past its two-second window.
    fc.array(
      fc.constantFrom<Step>("provider opens", "microphone opens", "audio", "audio", "audio"),
      { maxLength: 40, size: "max" },
    ),
    fc.array(
      fc.constantFrom<Step>("provider opens", "provider ready", "microphone opens", "audio"),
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
      const api = {
        start: vi.fn(async (_id: string) => await ready.promise),
        audio: vi.fn(async (_id: string, pcm: Uint8Array) => { sent.push(pcm[0]); }),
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
        let batch = 0;
        let delivered = 0;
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
            } else if (step === "audio" && onAudio) {
              // The microphone cannot deliver before capture was requested.
              done.audio = true;
              delivered++;
              batch = (batch + 1) % 256;
              (done.providerReady ? afterReady : beforeReady).push(batch);
              onAudio(new Uint8Array([batch, 0]));
            }
          });
          // Capture is requested when the provider opens or becomes ready.
          const listening = done.providerReady && done.microphoneOpen && done.audio;
          expect(hook.result.current.phase).toBe(listening ? "listening" : "connecting");
          const settled = delivered >= READY_TONE_SETTLE_BATCHES;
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
    // An on-device provider is ready as soon as the microphone delivers its
    // first batch; the tone used to play then, inside a headset's route switch.
    examples: [[[], ["provider opens", "audio", "microphone opens", "provider ready"]]],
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
