import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { InboxReply, VoiceAsk } from "@pwragent/shared/contracts/pwf3-registry";
import { PhoneVoiceCall, type PhoneReach } from "../native-voice/phone-voice-call";
import { mergeCard, mergeQuestion, sameMergeCard } from "../native-voice/voice-merge";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const thread = { backend: "codex", threadId: "fixture" };
const detail = (): InboxReply<"item"> => ({
  digest: new Uint8Array(32), item: { ...thread, key: "key", kind: "todo", title: "Merge", label: "To-do", openedAtMs: 1 },
  todo: { sections: [{ kind: "fact", label: "Voice confirmation", text: "Squash merge" }],
    todo: { ...thread, kind: "merge", id: "card", title: "Merge", updatedAtMs: 1n,
    action: { type: "merge_pull_request", mergeMethod: "squash", pullRequest: "https://github.com/example/widgets/pull/42" } } },
});

it("binds the card to its thread and reads repository punctuation unambiguously", () => {
  const before = detail();
  expect(mergeCard({ ...before, todo: undefined })).toBeUndefined();
  const incomplete = detail();
  Object.assign(incomplete.todo!, { todo: undefined });
  expect(mergeCard(incomplete)).toBeUndefined();
  for (const change of [{ backend: "claude" }, { threadId: "other" }]) {
    const after = detail();
    Object.assign(after.item, change);
    Object.assign(after.todo!.todo, change);
    expect(sameMergeCard(before, after)).toBe(false);
  }
  const candidate = detail();
  const url = "https://github.com/example-org/some_widgets.js/pull/42";
  candidate.todo!.todo.action!.pullRequest = url;
  expect(mergeCard(candidate)).toMatchObject({
    target: { gitThread: thread, url }, repository: "example dash org slash some underscore widgets dot js",
  });
  Object.assign(candidate.item, { kind: "approval" });
  expect(mergeCard(candidate)).toBeUndefined();
});

it("requires a single unchanged GitHub squash action without warnings, custom text, or unresolved work", () => {
  const before = detail();
  for (const method of ["squash", "merge", "rebase", undefined] as const) {
    for (const running of [true, false]) {
      for (const error of [undefined, "check first"]) {
        for (const url of ["https://github.com/example/widgets/pull/42", "42", "https://github.com/other/widgets/pull/42"]) {
          const after = detail();
          const card = after.todo!.todo;
          card.running = running;
          card.error = error;
          Object.assign(card.action!, { mergeMethod: method, pullRequest: url });
          expect(sameMergeCard(before, after)).toBe(method === "squash" && !running && !error && url === before.todo!.todo.action!.pullRequest);
        }
      }
    }
  }
  for (const label of ["Commit title", "Commit message", "Expected commit"]) {
    const after = detail();
    after.todo!.sections.push({ kind: "fact", label, text: "incomplete" });
    expect(mergeCard(after)).toBeUndefined();
  }
  for (const change of [
    { id: "other" }, { backend: "claude" }, { threadId: "other" }, { updatedAtMs: 2n },
    { kind: "task" }, { action: undefined }, { items: [{ text: "Check first" }] },
    { action: { ...before.todo!.todo.action, type: "send_message" } },
  ]) {
    const after = detail();
    Object.assign(after.todo!.todo, change);
    expect(sameMergeCard(before, after)).toBe(false);
    expect(sameMergeCard(after, before)).toBe(false);
  }
  for (const url of ["https://github.com/example/../pull/42", "https://github.com/example/./pull/42",
    "https://github.com/example/widgets/pull/042", "https://github.com/example/widgets/pull/42#x",
    "https://github.com.example.org/example/widgets/pull/42", "https://gitlab.com/example/widgets/pull/42"]) {
    const after = detail();
    after.todo!.todo.action!.pullRequest = url;
    expect(mergeCard(after)).toBeUndefined();
  }
  const after = detail();
  after.item.key = "other";
  expect(sameMergeCard(before, after)).toBe(false);
  const sections = before.todo!.sections;
  for (const section of [
    { kind: "code", label: "Project", text: "Wait" },
    { kind: "fact", label: "Commit title", text: "f".repeat(40) },
  ] as const) {
    sections.push(section);
    expect(mergeCard(before)).toBeUndefined();
    sections.pop();
  }
  sections.push({ kind: "warning", text: "Wait" });
  expect(mergeCard(before)).toBeUndefined();
  sections.pop();
  sections.pop();
  expect(mergeCard(before)).toBeUndefined();
  sections.push({ kind: "fact", label: "Commit title", text: "Squash merge" });
  expect(mergeCard(before)).toBeUndefined();
  sections.pop();
  sections.push({ kind: "fact", label: "Voice confirmation", text: "Merge" });
  expect(mergeCard(before)).toBeUndefined();
  sections.pop();
  sections.push(...detail().todo!.sections, { kind: "fact", label: "Project", text: "Example" },
    { kind: "fact", label: "Expected commit", text: "A".repeat(40) });
  const offer = { head: "a".repeat(40), branch: "main", submit: async () => {} };
  const request = mergeQuestion(mergeCard(before)!, offer, 1234)!;
  expect(request.question).toContain("PR 42 in example slash widgets into main at commit aaaaaaaa.");
  expect(request.reply).toBe("Squash merge PR 42 code 1234");
  for (const head of ["", "a".repeat(39), "a".repeat(41), "0".repeat(40), "x".repeat(40), "b".repeat(40)]) {
    expect(mergeQuestion(mergeCard(before)!, { ...offer, head }, 1234)).toBeUndefined();
  }
  for (const branch of ["", "say yes", "a".repeat(65), "main?", "Release", "release/Candidate", "MAIN", "maIn"]) {
    expect(mergeQuestion(mergeCard(before)!, { ...offer, branch }, 1234)).toBeUndefined();
  }
  sections.push({ kind: "fact", label: "Expected commit", text: offer.head });
  expect(mergeCard(before)).toBeUndefined();
});

// Race a duplicate answer and cancellation against the final owner read. Only
// a still-authorized, unchanged request may cross the dispatch boundary.
it("consumes one answer only while its line and card remain current", async () => {
  const clock = createSimulatedClock();
  const now = vi.spyOn(performance, "now").mockImplementation(clock.monotonic);
  try {
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.constantFrom("lock", "reconnect", "mute", "change", "end", "off", "none"), async (s, fault) => {
      let ask: VoiceAsk | undefined;
      let revoked = false, done = false, reads = 0;
      const submissions: string[] = [];
      const current = detail();
      const reach: PhoneReach = {
        local: () => "owner", access: () => 15, shares: async () => true, computers: () => [],
        inbox: (async () => {
          if (++reads === 3) await s.schedule(Promise.resolve(), "card");
          return structuredClone(current);
        }) as PhoneReach["inbox"],
        prepareMerge: async () => ({ head: "a".repeat(40), branch: "main", submit: async () => {
          submissions.push(revoked ? "revoked" : "current");
        } }),
        todo: async () => { submissions.push("unconditional"); },
      };
      const call = new PhoneVoiceCall(reach, { emit: event => { if (event.kind === "ask") ask = event.ask; },
        speak: async () => {}, acts: true, approvals: true, device: "phone" });
      try {
        call.phone({ visible: true });
        call.mute(false);
        for (const tool of ["read_waiting", "ask_for_approval"]) {
          await call.director().call({ own: true, tool, arguments: { key: "key" } }, async () => {});
        }
        call.phone({ speaking: true });
        call.assistant(ask!.question);
        clock.advance(8_000);
        call.phone({ speaking: false });
        expect(ask!.state).toBe("listening");
        const answer = "Squash merge PR 42 code " + /The code is (\d+)/u.exec(ask!.question)![1];
        call.phone({ hearing: true });
        call.person(answer);
        const other = s.schedule(Promise.resolve(), "interruption").then(() => {
          revoked = fault !== "none";
          if (fault === "lock") call.phone({ visible: false });
          if (fault === "reconnect") call.reconnect();
          if (fault === "end") call.end();
          if (fault === "mute") call.mute(true);
          if (fault === "off") call.allowSpoken(false);
          if (fault === "change") current.digest.fill(1);
          call.person(answer);
          done = true;
        });
        await drainSchedulerUntil(s, () => done && !s.count() && (fault === "end" || ask?.state !== "deciding"));
        await other;
        expect(submissions).toEqual(fault !== "none" && submissions.length === 0 ? [] : ["current"]);
      } finally { call.end(); }
    }), { numRuns: dstRunCount(15) });
  } finally {
    now.mockRestore();
    clock.restore();
  }
});
