import { requestsCallEnd } from "../../packages/shared/src/voice-end-request";

/** The data channel tells us when the server drained a specific response.
 * Neither that alone nor a quiet speaker says the last word reached the phone. */
const DEADLINE_MS = 35_000;
const digits = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
  .replace(/^(?:ok|okay|sure) /u, "").replace(/\b[0-9]\b/gu, digit => digits[Number(digit)]!);

type Playback = {
  since: number;
  transcript?: string;
  stopped?: number;
  heard?: number;
  started?: boolean;
  interrupted?: boolean;
  retired?: boolean;
};

export class VoiceEnding {
  request?: number;
  private final?: { summary: string; at: number };
  private previous?: { transcript: string; at: number };
  private response?: Playback;
  private readonly responses = new Map<string, Playback>();
  private tail = 2_500;

  get pending() { return this.request !== undefined; }
  get armed() { return !!this.final; }

  person(seq: number, text: string) {
    // A delayed batch can include earlier user turns. They can revoke a
    // request, but say nothing about which response is playing now.
    if (this.pending) this.cancel();
    if (requestsCallEnd(text)) this.request = seq;
  }

  assistant(text: string, now: number) {
    if (this.armed || text.length > 1_000) return;
    // The gateway emits closing before the assistant speaks its summary.
    // An earlier assistant final accounts for an older response, even if
    // the next summary repeats the very same words.
    const said = words(text);
    this.previous = { transcript: said, at: now };
    for (const [id, response] of this.responses) {
      if (response.transcript === said) this.retire(id, response);
    }
  }

  private retire(id: string, response: Playback) {
    if (response === this.response) this.response = undefined;
    if (response.transcript === this.previous?.transcript) this.previous = undefined;
    // Ignore duplicate and reordered events for this ID within the window.
    this.responses.set(id, { since: response.since, retired: true });
  }

  interrupt() {
    if (this.pending) return "cancel";
    // No request number yet. Keep the veto on this response only, so a
    // late transcript can still identify it on either side of closing.
    if (this.response) this.response.interrupted = true;
  }

  cancel() {
    this.request = this.final = undefined;
    this.previous = undefined;
    for (const [id, response] of this.responses) this.retire(id, response);
    this.tail = 2_500;
  }

  arm(request: number, summary: string, now: number) {
    if (this.request !== request || this.final) return;
    this.forgetOld(now);
    const summaryWords = words(summary);
    for (const response of this.responses.values()) {
      if (response.interrupted && response.transcript === summaryWords) return "cancel";
    }
    this.final = { summary: summaryWords, at: now };
  }

  outputLatency(seconds: number) {
    if (Number.isFinite(seconds) && seconds > 0) this.tail = 1_200 + Math.max(400, seconds * 1_000);
  }

  private forgetOld(now: number) {
    if (this.previous && now - this.previous.at >= DEADLINE_MS) this.previous = undefined;
    for (const [id, response] of this.responses) {
      if (this.responses.size <= 4 && now - response.since < DEADLINE_MS) break;
      this.responses.delete(id);
      if (this.response === response) this.response = undefined;
    }
  }

  // Evidence can precede the control line. It cannot create or arm a request.
  event(value: unknown, now: number) {
    if (!value || typeof value !== "object") return;
    const { type, response_id: id, transcript } = value as Record<string, unknown>;
    if (type === "input_audio_buffer.speech_started") return this.interrupt();
    if (typeof id !== "string" || !id || id.length > 256) return;
    if (type !== "output_audio_buffer.started" && type !== "output_audio_buffer.stopped"
      && type !== "response.output_audio_transcript.done" && type !== "output_audio_buffer.cleared") return;
    let response = this.responses.get(id);
    if (response?.retired) return;
    if (type === "output_audio_buffer.cleared") {
      if (response && response === this.response) return this.interrupt();
      if (response && !response.interrupted) this.retire(id, response);
      return;
    }
    if (!response) {
      // A short transcript can arrive before its start. Keep a bounded
      // window, never let a late transcript or stop select the active audio.
      response = { since: now };
      this.responses.set(id, response);
      this.forgetOld(now);
    }
    if (type === "output_audio_buffer.started" && !response.started) {
      response.started = true;
      this.response = response;
    }
    if (type === "output_audio_buffer.stopped") response.stopped ??= now;
    if (type === "response.output_audio_transcript.done" && typeof transcript === "string" && transcript.length <= 1_000) {
      response.transcript = words(transcript);
      if (response.transcript === this.previous?.transcript) return this.retire(id, response);
      if (response.interrupted && response.transcript === this.final?.summary) return "cancel";
    }
  }

  heard(now: number) {
    if (this.response) this.response.heard = now;
  }

  expired(now: number) {
    return !!this.final && now - this.final.at >= DEADLINE_MS;
  }

  ready(now: number) {
    const { final, response } = this;
    if (!final) {
      if (this.responses.size || this.previous) this.forgetOld(now);
      return false;
    }
    if (this.expired(now)) return true;
    return !!final.summary && response?.transcript === final.summary && !response.interrupted
      && response.heard !== undefined && response.stopped !== undefined
      && now - Math.max(response.heard, response.stopped, final.at) >= this.tail;
  }
}
