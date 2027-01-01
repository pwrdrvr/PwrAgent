import fc from "fast-check";
import { expect, it } from "vitest";
import { AcpSessionReplayNormalizer, acpSessionReplayNormalizerOptions } from "../acp/acp-session-normalizer";
import { readAntigravityWorker } from "../acp/antigravity-subagent-transcript";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const id = "12345678-abcd-4abc-bdef-1234567890ab";
const link = `[Reader](conversation://${id})`;

it("never opens a newly registered thread while the operator considers a link", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(), fc.integer({ min: 0, max: link.length }), fc.boolean(), fc.boolean(),
    async (scheduler, split, approved, register) => {
      let registered = false;
      let finished = false;
      const reads: boolean[] = [];
      const result = readAntigravityWorker({
        parent: "parent",
        role: "Reader",
        cwd: "/fixture",
        registered: () => registered,
        confirmLink: () => scheduler.schedule(Promise.resolve(approved), "confirmation"),
        ownerLink: async role => {
          await scheduler.schedule(Promise.resolve(), "owner replay");
          const history = new AcpSessionReplayNormalizer(acpSessionReplayNormalizerOptions("acp:antigravity", "/fixture"));
          const observe = (update: Record<string, unknown>) => history.apply({ sessionId: "parent", update, receivedAt: 1 });
          observe({ sessionUpdate: "tool_call", name: "invoke_subagent", toolCallId: "call_1", args: { Role: "Reader" } });
          for (const text of [link.slice(0, split), link.slice(split)]) {
            observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
          }
          return history.antigravityLaunchLink("call_1", role);
        },
        load: async (session, observe) => {
          reads.push(registered || session !== id);
          await scheduler.schedule(Promise.resolve(), "worker replay");
          observe({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } });
        },
      }).then(() => true, () => false);
      const registration = scheduler.schedule(Promise.resolve(), "register").then(() => { registered = register; });
      const all = Promise.all([result, registration]).finally(() => { finished = true; });
      await drainSchedulerUntil(scheduler, () => finished);
      const [opened] = await all;
      if (!register) expect(opened).toBe(approved);
      expect(reads).toEqual(opened && approved ? [false] : []);
    },
  ), { numRuns: dstRunCount(12) });
});
