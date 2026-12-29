import fc from "fast-check";
import { expect, it } from "vitest";
import { VoiceEnding } from "../apps/ios/voice-ending";

// The wire, the audio stream and the provider data channel have separate clocks.
// In each trace the tool may win or lose the race with audio. Loss is terminal.
it("needs the requested summary's complete playback, cancellation or the fixed deadline in every order", () => {
  const step = fc.constantFrom("tool", "start", "word", "pause", "done", "stop", "otherStop", "interrupt", "loss", "toolDone");
  fc.assert(fc.property(fc.boolean(), fc.array(step, { maxLength: 32, size: "max" }), (requested, order) => {
    const ending = new VoiceEnding();
    const summary = "Work continues.";
    let now = 0, allowed = requested, armed, start = false, heard = false, transcript = false, stopped = false;
    ending.person(1, requested ? "Hang up." : "Goodbye.");
    for (const action of [...order, "tool", "deadline"]) {
      now += 100;
      switch (action) {
        case "interrupt":
          ending.cancel();
          allowed = false;
          armed = undefined;
          break;
        case "loss":
          expect(ending.pending).toBe(allowed);
          return;
        case "tool":
          ending.arm(1, summary, now);
          if (allowed) armed ??= now;
          break;
        case "start":
          if (!start) ending.event({ type: "output_audio_buffer.started", response_id: "r" }, now);
          start = true;
          break;
        case "word":
          ending.heard(now);
          if (start) heard = true;
          break;
        case "pause": now += 2400; break;
        case "done":
          ending.event({ type: "response.output_audio_transcript.done", response_id: "r", transcript: summary }, now);
          transcript = true;
          break;
        case "stop":
          ending.event({ type: "output_audio_buffer.stopped", response_id: "r" }, now);
          stopped = true;
          break;
        case "otherStop": ending.event({ type: "output_audio_buffer.stopped", response_id: "old" }, now); break;
        case "toolDone": break; // A tool receipt carries no playback evidence.
        case "deadline": now += 40_000; break;
      }
      const finished = ending.ready(now);
      if (action === "deadline") expect(finished).toBe(allowed);
      if (finished) {
        expect(armed).toBeDefined();
        if (now - armed < 35_000) expect(start && heard && transcript && stopped).toBe(true);
        return;
      }
    }
  }));
});

it("joins early playback to the matching request across independent channel schedules", () => {
  const schedule = fc.shuffledSubarray(["user", "tool", "start", "audio", "words", "stop"], { minLength: 6 });
  fc.assert(fc.property(schedule, fc.boolean(), fc.boolean(), (order, matches, valid) => {
    const end = new VoiceEnding();
    let now = 0;
    for (const step of order) {
      now += 100;
      if (step === "user") end.person(7, "Hang up.");
      if (step === "tool") end.arm(valid ? 7 : 6, "Done.", now);
      if (step === "start") end.event({ type: "output_audio_buffer.started", response_id: "r" }, now);
      if (step === "audio") end.heard(now);
      if (step === "words") end.event({ type: "response.output_audio_transcript.done", response_id: "r", transcript: "Done." }, now);
      if (step === "stop") end.event({ type: "output_audio_buffer.stopped", response_id: matches ? "r" : "other" }, now);
    }
    const authorized = valid && order.indexOf("user") < order.indexOf("tool");
    const audible = order.indexOf("start") < order.indexOf("audio");
    expect(end.ready(now + 3000)).toBe(authorized && audible && matches);
  }), {
    numRuns: Number(process.env.MBT_RUNS) || 50,
    examples: [[["stop", "user", "start", "words", "tool", "audio"], true, true]],
  });
});

it("keeps an interruption with its output across delayed user finals and reordered transcript delivery", () => {
  const schedule = fc.shuffledSubarray(["words", "stop", "gateway", "interrupt"], { minLength: 4 });
  fc.assert(fc.property(schedule, fc.boolean(), fc.boolean(), (order, earlier, interrupt) => {
    const end = new VoiceEnding();
    end.event({ type: "output_audio_buffer.started", response_id: "r" }, 0);
    end.heard(100);
    let now = 100;
    function apply(result) {
      if (result === "cancel") end.cancel();
    }
    for (const action of order) {
      now += 100;
      if (action === "words") apply(end.event({ type: "response.output_audio_transcript.done", response_id: "r", transcript: "Done." }, now));
      if (action === "stop") apply(end.event({ type: "output_audio_buffer.stopped", response_id: "r" }, now));
      if (action === "interrupt" && interrupt) apply(end.event({ type: "input_audio_buffer.speech_started" }, now));
      if (action === "gateway") {
        if (earlier) end.person(1, "Goodbye.");
        end.person(2, "Hang up.");
        apply(end.arm(2, "Done.", now));
      }
    }
    expect([end.pending, end.ready(now + 3500), end.ready(now + 38_500)]).toEqual([!interrupt, !interrupt, !interrupt]);
  }), {
    numRuns: Number(process.env.MBT_RUNS) || 50,
    examples: [[["words", "interrupt", "stop", "gateway"], false, true]],
  });
});

it("does not let interrupted output cancel a different summary or a duplicate start select old audio", () => {
  const end = new VoiceEnding();
  end.event({ type: "output_audio_buffer.started", response_id: "old" }, 0);
  end.heard(100);
  end.event({ type: "input_audio_buffer.speech_started" }, 200);
  end.event({ type: "output_audio_buffer.started", response_id: "new" }, 300);
  end.event({ type: "output_audio_buffer.started", response_id: "old" }, 400);
  end.heard(500);
  end.event({ type: "response.output_audio_transcript.done", response_id: "old", transcript: "Working." }, 600);
  end.person(5, "Hang up.");
  end.arm(5, "Done.", 700);
  end.event({ type: "response.output_audio_transcript.done", response_id: "new", transcript: "Done." }, 800);
  end.event({ type: "output_audio_buffer.stopped", response_id: "new" }, 900);
  expect(end.ready(3500)).toBe(true);
});

it.each(["expired", "cleared", "cancelled", "replaced"])("does not reuse %s playback for an identical summary", stale => {
  const end = new VoiceEnding();
  end.event({ type: "output_audio_buffer.started", response_id: "a" }, 0);
  end.heard(100);
  end.event({ type: "response.output_audio_transcript.done", response_id: "a", transcript: "Done." }, 150);
  end.event({ type: "output_audio_buffer.stopped", response_id: "a" }, 200);
  if (stale === "cleared") {
    if (end.event({ type: "output_audio_buffer.cleared", response_id: "a" }, 300) === "cancel") end.cancel();
  }
  if (stale === "cancelled") end.cancel();
  if (stale === "replaced") end.event({ type: "output_audio_buffer.started", response_id: "b" }, 300);
  const at = stale === "expired" ? 36_000 : 400;
  end.person(2, "Hang up.");
  end.arm(2, "Done.", at);
  expect(end.ready(at + 3000)).toBe(false);
});

it("bounds a missing drain from the first tool result, even on replay", () => {
  const end = new VoiceEnding();
  end.person(4, "Can you hang up?");
  end.arm(4, "Done.", 100);
  end.arm(4, "Done.", 30_000);
  expect(end.ready(35_099)).toBe(false);
  expect(end.ready(35_100)).toBe(true);
});

it("requires audio on this phone and includes the route's output latency after the last word", () => {
  const end = new VoiceEnding();
  end.person(5, "Hang up");
  end.outputLatency(2);
  end.event({ type: "output_audio_buffer.started", response_id: "a" }, 50);
  end.event({ type: "response.output_audio_transcript.done", response_id: "a", transcript: "Sent!" }, 51);
  end.event({ type: "output_audio_buffer.stopped", response_id: "a" }, 60);
  end.arm(5, "Sent.", 90);
  expect(end.ready(9_000)).toBe(false);
  end.heard(9_000);
  expect(end.ready(12_199)).toBe(false);
  expect(end.ready(12_200)).toBe(true);
});

it("cannot use old words, old stops, or a cancelled request to finish a later response", () => {
  const end = new VoiceEnding();
  end.person(3, "End the call.");
  end.cancel();
  end.arm(3, "Sent.", 10);
  expect(end.pending).toBe(false);
  end.person(4, "Hang up.");
  end.arm(3, "Sent.", 20);
  expect(end.armed).toBe(false);
  end.arm(4, "Sent.", 30);
  end.event({ type: "output_audio_buffer.started", response_id: "old" }, 40);
  end.event({ type: "response.output_audio_transcript.done", response_id: "old", transcript: "Sent." }, 50);
  end.event({ type: "output_audio_buffer.started", response_id: "new" }, 60);
  end.event({ type: "output_audio_buffer.cleared", response_id: "old" }, 70);
  end.event({ type: "output_audio_buffer.stopped", response_id: "old" }, 80);
  end.heard(100);
  end.event({ type: "output_audio_buffer.stopped", response_id: "new" }, 200);
  end.event({ type: "response.output_audio_transcript.done", response_id: "new", transcript: "Just checking." }, 300);
  expect(end.ready(10_000)).toBe(false);
  expect(end.armed).toBe(true);
});

it("correlates reordered transcripts without requiring identical punctuation or numeral spelling", () => {
  const end = new VoiceEnding();
  end.person(7, "End this call");
  end.event({ type: "response.output_audio_transcript.done", response_id: "r", transcript: "Okay, three builds started!" }, 10);
  end.event({ type: "output_audio_buffer.started", response_id: "r" }, 20);
  end.heard(50);
  end.arm(7, "3 builds started.", 80);
  end.event({ type: "output_audio_buffer.stopped", response_id: "r" }, 100);
  expect(end.ready(2599)).toBe(false);
  expect(end.ready(2600)).toBe(true);
});
