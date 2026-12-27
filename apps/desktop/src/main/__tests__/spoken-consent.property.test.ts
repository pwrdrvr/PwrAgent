import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  readAnswer, SpokenConsent, wasReadOut, type ConsentEffect, type PhoneSound, type SpokenRequest,
} from "../native-voice/spoken-consent";

const runs = Number(process.env.MBT_RUNS ?? 300);
const request: SpokenRequest = {
  question: "On Studio, the thread Fix the login page wants to run npm test. Should I approve it?",
  exact: "Studio Fix the login page npm test",
  again: "Approve npm test, yes or no?",
};
const words = (text: string) => text.split(" ").length;

/** Everything that can reach the decision, with the label the oracle uses. */
type Step =
  | { kind: "say"; what: "question" | "again" | "cut" | "chat" | "aside" }
  | { kind: "speaker"; on: boolean }
  | { kind: "microphone"; on: boolean }
  | { kind: "person"; text: string }
  | { kind: "visible"; on: boolean }
  | { kind: "working"; on: boolean }
  | { kind: "wait"; ms: number };
const said = {
  question: request.question, again: request.again,
  cut: "On Studio, the thread Fix the login page wants to run something.",
  chat: "I also found two other threads that finished a while ago. Do you want me to delete both of their branches now?",
  aside: "Yes, one moment.",
};
const strictYes = ["Yes.", "Yeah", "yes please", "Yes, approve it.", "Go ahead and approve it", "Approve that"];
const notYes = ["no", "Yes but not that one", "okay", "what does it do?", "the agent said yes", "Decline it.", "", "approve the other one"];

const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ kind: fc.constant("say" as const), what: fc.constantFrom("question", "question", "again", "cut", "chat", "aside") }) as fc.Arbitrary<Step> },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("speaker" as const), on: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("microphone" as const), on: fc.boolean() }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("person" as const), text: fc.constantFrom(...strictYes, ...strictYes, ...notYes) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("visible" as const), on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("working" as const), on: fc.boolean() }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(50, 700, 1500, 3100, 6000, 21_000) }) },
);

class Run {
  now = 0;
  sound: PhoneSound = { speaking: false, hearing: false, visible: true, working: false };
  consent = new SpokenConsent(request, this.sound, 0);
  effects: ConsentEffect[] = [];
  apply(value: Step): ConsentEffect[] {
    let effects: ConsentEffect[] = [];
    const before = { ...this.sound };
    if (value.kind === "say") effects = this.consent.assistant(said[value.what], this.now);
    else if (value.kind === "person") effects = this.consent.user(value.text, this.now);
    else if (value.kind === "wait") effects = this.consent.tick(this.now += value.ms);
    else {
      const name = ({ speaker: "speaking", microphone: "hearing", visible: "visible", working: "working" } as const)[value.kind];
      this.sound[name] = value.on;
      effects = this.consent.changed(before, this.now);
    }
    this.effects.push(...effects);
    return effects;
  }
}

/**
 * The oracle knows only the trace. A spoken yes counts when, looking back from
 * it, the person started to speak while the speaker was quiet, after a whole
 * question had been said and had had the time to be heard, with nothing else
 * of any length said in between, and the phone on screen.
 */
function mayAllow(trace: Step[]): boolean {
  const last = trace.at(-1)!;
  const persons = trace.filter(({ kind }) => kind === "person");
  const answer = persons.at(-1) as Extract<Step, { kind: "person" }> | undefined;
  if (!answer || !strictYes.includes(answer.text)) return false;
  // Either the words complete it, or the phone's late word that it heard them.
  if (last !== answer && !(last.kind === "microphone" && last.on)) return false;
  let visible = true, speaker = false, microphone = false, since = -1, audible = 0, asked = false, answerable = false;
  trace.forEach((value, i) => {
    if (value.kind === "visible") visible = value.on;
    if (value.kind === "wait" && speaker) audible += value.ms;
    if (value.kind === "speaker") {
      if (value.on && !speaker) since = i;
      speaker = value.on;
    }
    if (value.kind === "say") {
      if (value.what === "question" || value.what === "again") asked = true;
      if (value.what === "chat") asked = false;
    }
    if (value.kind === "microphone") {
      if (value.on && !microphone && !speaker) answerable = asked;
      microphone = value.on;
    }
  });
  return visible && since >= 0 && answerable && audible >= words(request.again) * 160;
}

describe("a spoken approval", () => {
  it("is only ever a clear yes that began after the whole question, once", () => {
    let allowed = 0;
    fc.assert(fc.property(fc.array(step, { minLength: 4, maxLength: 40, size: "max" }), fc.boolean(), (steps, led) => {
      const run = new Run();
      const trace: Step[] = [];
      const lead: Step[] = led ? [{ kind: "speaker", on: true }, { kind: "say", what: "question" }, { kind: "wait", ms: 6000 }, { kind: "speaker", on: false }] : [];
      let decided = 0;
      for (const value of [...lead, ...steps]) {
        trace.push(value);
        for (const effect of run.apply(value)) {
          if (effect.kind !== "decide") continue;
          expect(++decided).toBe(1);
          if (effect.choice === "allow") {
            allowed++;
            expect(mayAllow(trace)).toBe(true);
          }
        }
        if (!run.sound.visible) expect(run.consent.open).toBe(false);
      }
    }), { numRuns: runs });
    // The generator has to reach what it guards.
    expect(allowed).toBeGreaterThan(runs / 100);
  });

  it("never takes words said before the question ended, or to something said later, for the answer", () => {
    let allowed = 0;
    // One event per thing that happens in the room. Its transcript comes later, in order. A noise has none.
    const sound = fc.record({ gap: fc.integer({ min: -400, max: 2600 }), length: fc.integer({ min: 100, max: 900 }),
      late: fc.integer({ min: 0, max: 2300 }), who: fc.constantFrom("person", "person", "noise", "voice") });
    fc.assert(fc.property(fc.array(sound, { minLength: 1, maxLength: 5 }), fc.integer({ min: 0, max: 4 }), (sounds, before) => {
      const run = new Run();
      const events: { at: number; step: Step; onset?: number }[] = [{ at: 0, step: { kind: "speaker", on: true } }, { at: 300, step: { kind: "say", what: "question" } }];
      const end = 7000;
      events.push({ at: end, step: { kind: "speaker", on: false } });
      let at = end - before * 700, transcript = 0, quiet = 0;
      const voices: [number, number][] = [];
      for (const { gap, length, late, who } of sounds) {
        // Someone can speak over the voice, which goes on.
        // The microphone cannot tell two sounds apart that overlap in one room.
        const onset = Math.max(at + gap, who === "voice" ? 1 : quiet + 1);
        at = Math.max(at, onset + length);
        if (who === "voice") {
          if (onset <= Math.max(end, voices.at(-1)?.[1] ?? 0)) continue;
          at = onset + length;
          voices.push([onset, at]);
          events.push({ at: onset, step: { kind: "say", what: "aside" } }, { at: onset, step: { kind: "speaker", on: true } }, { at, step: { kind: "speaker", on: false } });
          continue;
        }
        quiet = onset + length;
        events.push({ at: onset, step: { kind: "microphone", on: true } }, { at: onset + length, step: { kind: "microphone", on: false } });
        if (who === "person") events.push({ at: transcript = Math.max(transcript + 1, onset + length + late), step: { kind: "person", text: "Yes." }, onset });
      }
      events.sort((left, right) => left.at - right.at);
      for (const { at: when, step: value, onset } of events) {
        const effects: ConsentEffect[] = [];
        while (run.now + 200 < when) effects.push(...run.apply({ kind: "wait", ms: 200 }));
        effects.push(...run.apply({ kind: "wait", ms: Math.max(0, when - run.now) }));
        // Time alone never decides.
        expect(effects.filter(({ kind }) => kind === "decide")).toEqual([]);
        // The app asks again by speaking. This trace holds no second question.
        if (effects.some(({ kind }) => kind === "speak")) return;
        const decided = run.apply(value).some(({ kind }) => kind === "decide");
        if (!decided) continue;
        allowed++;
        expect(onset).toBeGreaterThanOrEqual(end);
        // Nor over the voice. A short remark that ended before it asks nothing new.
        expect(voices.some(([from, to]) => from < onset! && onset! < to)).toBe(false);
      }
    }), { numRuns: runs * 2 });
    expect(allowed).toBeGreaterThan(runs / 20);
  });

  it("is heard whichever of the service and the phone is slower", () => {
    fc.assert(fc.property(
      fc.record({ transcriptLate: fc.integer({ min: 0, max: 2500 }), soundLate: fc.integer({ min: 0, max: 900 }), yes: fc.constantFrom(...strictYes),
        reply: fc.option(fc.integer({ min: 200, max: 1500 }), { nil: undefined }), doneEarly: fc.boolean() }),
      ({ transcriptLate, soundLate, yes, reply, doneEarly }) => {
        const run = new Run();
        const events: [number, Step][] = [
          [0, { kind: "speaker", on: true }], [doneEarly ? 500 : 7000, { kind: "say", what: "question" }], [6900, { kind: "speaker", on: false }],
          [9000 + soundLate, { kind: "microphone", on: true }], [9600 + soundLate, { kind: "microphone", on: false }],
          [9500 + transcriptLate, { kind: "person", text: yes }],
        ];
        // The voice may answer before its own transcript says what it answered.
        if (reply !== undefined) events.push([9600 + soundLate + reply, { kind: "speaker", on: true }]);
        events.sort(([a], [b]) => a - b);
        for (const [at, value] of events) {
          while (run.now + 250 < at) run.apply({ kind: "wait", ms: 250 });
          run.apply({ kind: "wait", ms: at - run.now });
          run.apply(value);
        }
        expect(run.effects.filter(({ kind }) => kind === "decide")).toEqual([{ kind: "decide", choice: "allow" }]);
      }), { numRuns: runs });
  });

  it("lets a noise that never became words expire when the voice goes on", () => {
    const run = new Run();
    const steps: Step[] = [{ kind: "speaker", on: true }, { kind: "say", what: "question" }, { kind: "wait", ms: 6000 }, { kind: "speaker", on: false },
      { kind: "microphone", on: true }, { kind: "microphone", on: false }, { kind: "speaker", on: true }, { kind: "wait", ms: 4000 }, { kind: "person", text: "Yes." }];
    for (const value of steps) run.apply(value);
    expect(run.effects.some(({ kind }) => kind === "decide")).toBe(false);
  });

  it("asks for the question itself when nobody reads it, then gives up to the buttons", () => {
    const run = new Run();
    for (let i = 0; i < 400; i++) run.apply({ kind: "wait", ms: 500 });
    expect(run.effects.filter(({ kind }) => kind === "speak")).toEqual([{ kind: "speak", text: request.question }]);
    expect(run.consent.state).toBe("tap");
  });

  it("reads again after an unclear answer, and stops asking after a few", () => {
    const run = new Run();
    const ask = (what: "question" | "again") => {
      run.apply({ kind: "speaker", on: true });
      run.apply({ kind: "say", what });
      run.apply({ kind: "wait", ms: 6000 });
      run.apply({ kind: "speaker", on: false });
      run.apply({ kind: "microphone", on: true });
      run.apply({ kind: "microphone", on: false });
      return run.apply({ kind: "person", text: "okay" });
    };
    expect(ask("question")).toContainEqual({ kind: "speak", text: request.again });
    expect(ask("again")).toContainEqual({ kind: "speak", text: request.again });
    expect(ask("again")).toEqual([{ kind: "state", state: "tap", note: expect.any(String) }]);
  });
});

describe("what a person said", () => {
  it.each([
    ["Yes.", "yes"], ["yeah, go ahead", "yes"], ["Okay, yes, approve it please", "yes"], ["Allow it", "yes"],
    ["No", "no"], ["no, approve the other one", "no"], ["Wait, what is that?", "no"], ["don't", "no"], ["Not yet", "no"], ["never mind", "no"],
    ["Decline it", "decline"], ["No, deny that.", "decline"],
    ["Okay", "unclear"], ["sure", "unclear"], ["yes but only the first part", "unclear"], ["uh-huh", "unclear"], ["yes no", "unclear"],
    ["What's it going to run?", "other"], ["", "other"], ["...", "other"],
  ])("%j is %s", (text, answer) => expect(readAnswer(text)).toBe(answer));

  it("finds no yes in a longer sentence, whatever surrounds it", () => {
    fc.assert(fc.property(fc.constantFrom(...strictYes), fc.array(fc.constantFrom("not", "thread", "it", "says", "never", "delete", "two", "please don’t", "maybe"), { minLength: 1, maxLength: 5 }),
      fc.boolean(), (yes, rest, first) => {
        const text = first ? `${yes} ${rest.join(" ")}` : `${rest.join(" ")} ${yes}`;
        // “it” and “please” can belong to a yes. Every other word changes it.
        if (rest.every(word => word === "it")) return;
        expect(readAnswer(text)).not.toBe("yes");
      }), { numRuns: runs });
  });

  it("counts the question as read only when it was the last thing said and named all it allows", () => {
    expect(wasReadOut(request, "Sure. " + request.question)).toBe(true);
    expect(wasReadOut(request, request.question.replace("wants to", "would like to"))).toBe(true);
    expect(wasReadOut(request, request.question.replace("npm test", "a command"))).toBe(false);
    expect(wasReadOut(request, request.question + " " + said.chat)).toBe(false);
  });
});
