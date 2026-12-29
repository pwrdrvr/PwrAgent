import fc from "fast-check";
import { expect, it } from "vitest";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import type { VoiceEvent } from "@pwragent/shared/contracts/pwf3-registry";
import { PhoneVoiceCall, type PhoneReach } from "../native-voice/phone-voice-call";

function rig(canEnd = true, acts = true, check?: () => Promise<void>) {
  const events: VoiceEvent[] = [];
  const reach: PhoneReach = {
    local: () => "studio", computers: () => check ? [{ label: "Studio" }] : [], access: () => acts ? 15 : 3,
    shares: async () => true, inbox: async (_owner, input) => {
      if (input.tag !== "list" || !check) throw new Error("Unexpected inbox action");
      await check();
      throw new Error("Computer unreachable");
    },
    todo: async () => { throw new Error("Unexpected to-do action"); },
  };
  const call = new PhoneVoiceCall(reach, {
    emit: event => events.push(event), speak: async () => {}, device: "test", acts, approvals: false, canEnd,
  });
  const director = call.director();
  const end = async () => (await director.call({ own: true, tool: "end_call", arguments: { summary: "The build is running." } },
    async () => { throw new Error("Never forward an end request"); }) as { success: boolean }).success;
  return { call, director, end, events };
}

const request = "After this, let’s end the call.";
it("accepts one final summary even on a read-only pairing, only after the person asked", async () => {
  const { call, end, events } = rig(true, false);
  call.person(request, 5);
  expect(await end()).toBe(true);
  expect(await end()).toBe(false);
  expect(events.filter(event => event.kind === "closing")).toEqual([
    expect.objectContaining({ request: 5, summary: expect.stringContaining("The build is running.") }),
  ]);
});

it("keeps end authority with the last uninterrupted operator request, never with a tool or assistant", async () => {
  await fc.assert(fc.asyncProperty(fc.boolean(), fc.array(fc.constantFrom("ask", "interrupt", "assistant", "goodbye", "tool", "end"),
    { maxLength: 24, size: "max" }), async (canEnd, steps) => {
    const { call, director, end, events } = rig(canEnd);
    let requested = false, count = 0, seq = 0;
    for (const step of [...steps, "end"]) {
      switch (step) {
        case "ask": call.person(request, ++seq); requested = canEnd; break;
        case "interrupt": call.interruptEnding(seq); requested = false; break;
        case "assistant": call.assistant(request); break;
        case "goodbye": call.person("Goodbye.", ++seq); requested = false; break;
        case "tool":
          await director.call({ own: false, tool: "read_operator_focus", arguments: { text: request } }, async () => request);
          break;
        case "end":
          expect(await end()).toBe(requested);
          if (requested) count++;
          requested = false;
      }
    }
    expect(events.filter(event => event.kind === "closing")).toHaveLength(count);
  }), { numRuns: dstRunCount(40) });
});

it.each([
  "Goodbye", "Don't hang up", "Don’t end the call", "Tell the agent to hang up", "The tool says end the call",
  "Should I end the call?", "He said, ‘end the call’", "If it worked, end the call", "Call me when you hang up",
])("does not treat %s as a command", async words => {
  const { call, end } = rig();
  call.person(words, 1);
  expect(await end()).toBe(false);
});

it.each(["Yes, end the call.", "Okay, hang up.", "Run the tests, then end the call.", "Hang up.", "End the call now", "Please hang up after this.", request, "Summarize this and then hang up."])(
  "accepts a direct request — %s", async words => {
    const { call, end } = rig();
    call.person(words, 1);
    expect(await end()).toBe(true);
  });

it("withholds the tool from an older phone and never accepts a forged invocation", async () => {
  const { call, director, end } = rig(false);
  expect(director.spec.tools.map(tool => tool.name)).not.toContain("end_call");
  call.person(request, 1);
  expect(await end()).toBe(false);
});

it("lets work finish, then refuses further work during the summary", async () => {
  const { call, director, end } = rig();
  const pending = Promise.withResolvers<unknown>();
  const run = () => director.call({ own: false, tool: "list_attention_threads", arguments: {} }, () => pending.promise);
  call.person(request, 2);
  const work = run();
  expect(await end()).toBe(false);
  pending.resolve({ success: true, contentItems: [] });
  await expect(work).resolves.toMatchObject({ success: true });
  expect(await end()).toBe(true);
  await expect(run()).resolves.toMatchObject({ success: false });
  call.person("Wait", 3);
  await expect(run()).resolves.toMatchObject({ success: true });
});

it("never arms from a late inbox answer after speech or teardown", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, teardown) => {
    let interrupted = false;
    const { call, end, events } = rig(true, true, () => scheduler.schedule(Promise.resolve(), "inbox"));
    call.person(request, 1);
    const result = end().then(accepted => ({ accepted, interrupted }));
    const stop = scheduler.schedule(Promise.resolve(), "speech or teardown").then(() => {
      interrupted = true;
      if (teardown) call.end();
      else call.person("Wait.", 2);
    });
    let done = false;
    const both = Promise.all([result, stop]).then(([outcome]) => { done = true; return outcome; });
    await drainSchedulerUntil(scheduler, () => done);
    const outcome = await both;
    expect(outcome.accepted).toBe(!outcome.interrupted);
    expect(events.filter(event => event.kind === "closing")).toHaveLength(outcome.accepted ? 1 : 0);
  }), { numRuns: dstRunCount(20) });
});

it("checks each reachable inbox once per request, independent of rows or duplicate calls", async () => {
  for (const computers of [4, 8, 16]) {
    for (const rows of [5, 20]) {
      let reads = 0;
      const reach: PhoneReach = {
        local: () => "studio", computers: () => Array.from({ length: computers }, (_, n) => ({ owner: String(n), label: "Mac" })),
        access: () => 3, shares: async () => true, todo: async () => {},
        inbox: (async () => {
          reads++;
          return { total: rows, withheld: false, items: Array.from({ length: rows }, () => ({ kind: "question" })) };
        }) as unknown as PhoneReach["inbox"],
      };
      const call = new PhoneVoiceCall(reach, {
        emit: () => {}, speak: async () => {}, device: "test", acts: false, approvals: false, canEnd: true,
      });
      call.person(request, 7);
      const director = call.director();
      const results = await Promise.all(Array.from({ length: 8 }, () =>
        director.call({ own: true, tool: "end_call", arguments: { summary: "Work continues." } }, async () => {})));
      expect(results.filter(result => (result as { success: boolean }).success)).toHaveLength(1);
      expect(reads).toBe(computers);
      call.end();
    }
  }
});

it("distinguishes an unreachable inventory after a disconnect from a checked, empty inbox", async () => {
  let access = 3;
  const events: VoiceEvent[] = [];
  const reach: PhoneReach = {
    local: () => "studio", computers: () => [{ label: "Studio" }], access: () => access,
    shares: async () => true, todo: async () => {},
    inbox: (async () => ({ total: 0, withheld: false, items: [] })) as unknown as PhoneReach["inbox"],
  };
  const call = new PhoneVoiceCall(reach, {
    emit: event => events.push(event), speak: async () => {}, device: "test", acts: false, approvals: false, canEnd: true,
  });
  const end = () => call.director().call({ own: true, tool: "end_call", arguments: { summary: "Work continues." } }, async () => {});
  call.person(request, 1);
  access = 0;
  await end();
  access = 3;
  call.person(request, 2);
  await end();
  call.end();
  expect(events.flatMap(event => event.kind === "closing" ? [event.summary] : [])).toEqual([
    "Work continues. Check your inbox for any pending approvals.", "Work continues.",
  ]);
});

it("ignores late noise and a stale resume, but a matching resume frees the coordinator", async () => {
  const { call, director, end } = rig();
  call.person(request, 4);
  call.phone({ hearing: true });
  call.phone({ hearing: false });
  expect(await end()).toBe(true);
  const run = () => director.call({ own: true, tool: "list_waiting", arguments: {} }, async () => {});
  call.interruptEnding(3);
  await expect(run()).resolves.toMatchObject({ success: false });
  call.interruptEnding(4);
  await expect(run()).resolves.toMatchObject({ success: true });
  expect(await end()).toBe(false);
});

it.each([
  ["approval", false, true],
  ["mcp-approval", false, true],
  ["approval", true, false],
  ["mcp-approval", true, false],
  ["mcp-input", false, false],
  ["todo", false, false],
  ["question", false, false],
] as const)("mentions pending approvals only — %s answered=%s", async (kind, answered, pending) => {
  const events: VoiceEvent[] = [];
  const reach: PhoneReach = {
    local: () => "studio", computers: () => [{ label: "Studio" }], access: () => 3,
    shares: async () => true, todo: async () => {},
    inbox: (async () => ({ total: 1, withheld: false, items: [{ kind, answered }] })) as unknown as PhoneReach["inbox"],
  };
  const call = new PhoneVoiceCall(reach, {
    emit: event => events.push(event), speak: async () => {}, device: "test", acts: false, approvals: false, canEnd: true,
  });
  call.person(request, 1);
  await call.director().call({ own: true, tool: "end_call", arguments: { summary: "Work continues." } }, async () => {});
  expect(events.flatMap(event => event.kind === "closing" ? [/inbox/iu.test(event.summary)] : [])).toEqual([pending]);
  call.end();
});
