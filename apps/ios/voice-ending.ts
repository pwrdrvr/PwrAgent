import { requestsCallEnd } from "../../packages/shared/src/voice-end-request";

/** The data channel tells us when the server drained a specific response.
 * Neither that alone nor a quiet speaker says the last word reached the phone. */
const DEADLINE_MS = 35_000;
const digits = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const words = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
  .replace(/^(?:ok|okay|sure) /u, "").replace(/\b[0-9]\b/gu, digit => digits[Number(digit)]!);

type Playback = { since: number; transcript?: string; stopped?: number; heard?: number };

export class VoiceEnding {
  request?: number;
  private final?: { summary: string; at: number };
  private response?: Playback;
  private readonly responses = new Map<string, Playback>();
  private tail = 2_500;

  get pending() { return this.request !== undefined; }
  get armed() { return !!this.final; }

  person(seq: number, text: string) {
    if (!requestsCallEnd(text)) return this.cancel();
    // An earlier request must never lend its audio to a new one. Otherwise
    // the data channel may already have delivered this turn's response.
    if (this.pending) this.cancel();
    this.request = seq;
  }

  cancel() {
    this.request = this.final = this.response = undefined;
    this.responses.clear();
    this.tail = 2_500;
  }

  arm(request: number, summary: string, now: number) {
    if (this.request !== request || this.final) return;
    this.forgetOld(now);
    this.final = { summary: words(summary), at: now };
  }

  outputLatency(seconds: number) {
    if (Number.isFinite(seconds) && seconds > 0) this.tail = 1_200 + Math.max(400, seconds * 1_000);
  }

  private forgetOld(now: number) {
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
    if (type === "input_audio_buffer.speech_started") return "cancel";
    if (typeof id !== "string" || !id || id.length > 256) return;
    if (type !== "output_audio_buffer.started" && type !== "output_audio_buffer.stopped"
      && type !== "response.output_audio_transcript.done" && type !== "output_audio_buffer.cleared") return;
    let response = this.responses.get(id);
    if (type === "output_audio_buffer.cleared") {
      if (response && response === this.response) return "cancel";
      this.responses.delete(id);
      return;
    }
    if (!response) {
      // A short transcript can arrive before its start. Keep a bounded
      // window, never let a late transcript or stop select the active audio.
      response = { since: now };
      this.responses.set(id, response);
      this.forgetOld(now);
    }
    if (type === "output_audio_buffer.started") this.response = response;
    if (type === "output_audio_buffer.stopped") response.stopped ??= now;
    if (type === "response.output_audio_transcript.done" && typeof transcript === "string" && transcript.length <= 1_000) {
      response.transcript = words(transcript);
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
      if (this.responses.size) this.forgetOld(now);
      return false;
    }
    if (this.expired(now)) return true;
    return !!final.summary && response?.transcript === final.summary
      && response.heard !== undefined && response.stopped !== undefined
      && now - Math.max(response.heard, response.stopped, final.at) >= this.tail;
  }
}
