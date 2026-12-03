import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { READY_TONE_CLOSE_MS, startDictationCapture } from "../dictation-capture";

type FakeOscillator = { frequency: { value: number }; connect: () => void; start: () => void; stop: () => void };

// A Web Audio stand-in whose contexts never render: no oscillator ever ends.
class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static failNext = false;
  state = "running";
  currentTime = 0;
  destination = {};
  audioWorklet = { addModule: async () => {} };
  oscillators: FakeOscillator[] = [];
  close = vi.fn(async () => { this.state = "closed"; });

  constructor() {
    if (FakeAudioContext.failNext) {
      FakeAudioContext.failNext = false;
      throw new DOMException("No audio output device.", "NotSupportedError");
    }
    FakeAudioContext.instances.push(this);
  }

  createMediaStreamSource() {
    return { connect: () => {} };
  }

  createGain() {
    return { connect: () => {}, gain: { setValueAtTime: () => {}, linearRampToValueAtTime: () => {} } };
  }

  createOscillator() {
    const note = { frequency: { value: 0 }, connect: () => {}, start: () => {}, stop: () => {} };
    this.oscillators.push(note);
    return note;
  }

  async resume() {}
}

class FakeAudioWorkletNode {
  port = { onmessage: null, postMessage: () => {}, close: () => {} };
  onprocessorerror = null;
  connect() {}
}

beforeEach(() => {
  FakeAudioContext.instances = [];
  FakeAudioContext.failNext = false;
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeAudioWorkletNode);
  const track = { readyState: "live", addEventListener: () => {}, removeEventListener: () => {}, stop: () => {} };
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [track] }) },
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function openCapture() {
  const capture = await startDictationCapture(new AbortController().signal, () => {}, () => {});
  const [captureContext] = FakeAudioContext.instances;
  return { capture, captureContext };
}

// The capture context opened its output before a Bluetooth headset switched
// to its call profile, so the tone plays on a context opened when it sounds.
it("plays the ready tone on its own context, never the capture context", async () => {
  const { capture, captureContext } = await openCapture();
  capture.playReadyTone();
  expect(FakeAudioContext.instances).toHaveLength(2);
  expect(captureContext.oscillators).toHaveLength(0);
  expect(FakeAudioContext.instances[1].oscillators.map((note) => note.frequency.value)).toEqual([660, 880]);
});

it("closes the tone context even when its notes never finish", async () => {
  const { capture } = await openCapture();
  vi.useFakeTimers();
  capture.playReadyTone();
  const tone = FakeAudioContext.instances[1];
  expect(tone.close).not.toHaveBeenCalled();
  vi.advanceTimersByTime(READY_TONE_CLOSE_MS);
  expect(tone.close).toHaveBeenCalledOnce();
});

it("never ends dictation when the tone cannot play", async () => {
  const { capture, captureContext } = await openCapture();
  FakeAudioContext.failNext = true;
  expect(() => capture.playReadyTone()).not.toThrow();
  expect(captureContext.close).not.toHaveBeenCalled();
});
