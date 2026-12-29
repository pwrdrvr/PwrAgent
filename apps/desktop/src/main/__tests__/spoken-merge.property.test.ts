import { expect, it } from "vitest";
import fc from "fast-check";
import { SpokenConsent, type PhoneSound } from "../native-voice/spoken-consent";

const reply = "Squash merge PR 42 code 1234";
const question = "Squash merge PR 42 in fixture slash repo into main at commit a123456. The code is 1234.";
const request = { question, exact: question, again: question, reply };

function attempt(read: string, heard: string, mic = true, at = 10_500) {
  const sound: PhoneSound = { speaking: false, hearing: false, visible: true, working: false };
  const consent = new SpokenConsent(request, sound, 0);
  function change(patch: Partial<PhoneSound>, when: number) {
    const before = { ...sound };
    Object.assign(sound, patch);
    consent.changed(before, when);
  }
  change({ speaking: true }, 0);
  consent.assistant(read, 2_000);
  change({ speaking: false }, 10_000);
  if (mic) change({ hearing: true }, 10_200);
  const actions = [heard, heard].flatMap(text => consent.user(text, at));
  return actions.filter(effect => effect.kind === "decide").length;
}

it("requires the exact named answer to the exact readback with fresh sound, once", () => {
  for (const read of [question, question.replace("PR 42", "PR 24"), question + " Or PR 99?",
    question.replace("fixture slash repo", "repo slash fixture"), question.replace("main", "release"),
    question.replace("a123456", "a123457"), question.replace("1234.", "1243."), "Do not " + question]) {
    for (const words of [reply, "Yes", "approve", "No", "decline", reply + " if green", "Do not " + reply,
      reply.replace("42", "24"), reply.replace("1234", "1235"), reply.replace("Squash", "Rebase")]) {
      for (const mic of [true, false]) {
        expect(attempt(read, words, mic), JSON.stringify({ read, words, mic })).toBe(Number(read === question && words === reply && mic));
      }
    }
  }
  expect(attempt(question, reply, true, 30_000)).toBe(0);
  expect(attempt(question.replace("1234.", "1 2 3 4."), reply)).toBe(1);
  expect(attempt(question, "Squash-merge PR #42, code 1 2 3 4.")).toBe(1);
  expect(attempt(question, "Squash merge PR 42 code 1,234?")).toBe(0);
});

it("never reopens an overlapping merge challenge after silence or background noise", () => {
  for (const alreadySpeaking of [false, true]) {
    for (const delay of [2_999, 3_000, 3_001, 10_000]) {
      const sound = { speaking: true, hearing: alreadySpeaking, visible: true, working: false };
      const consent = new SpokenConsent(request, sound, 0);
      const change = (patch: Partial<PhoneSound>, at: number) => {
        const before = { ...sound };
        Object.assign(sound, patch);
        consent.changed(before, at);
      };
      consent.assistant(question, 1_000);
      change({ hearing: true }, 2_000);
      change({ hearing: false }, 5_000);
      change({ speaking: false }, 5_000 + delay);
      consent.tick(6_000 + delay);
      change({ hearing: true }, 7_000 + delay);
      expect(consent.user(reply, 8_000 + delay)).not.toContainEqual(expect.objectContaining({ kind: "decide" }));
      expect(consent.open).toBe(false);
    }
  }
});

it("cannot approve a different number or reuse an earlier challenge", () => {
  const number = (right: number) => fc.oneof(fc.constant(right), fc.integer({ min: 1, max: 9999 }));
  fc.assert(fc.property(number(42), number(1234), (pr, code) => {
    expect(attempt(question, `Squash merge PR ${pr} code ${code}`)).toBe(Number(pr === 42 && code === 1234));
  }));
});
