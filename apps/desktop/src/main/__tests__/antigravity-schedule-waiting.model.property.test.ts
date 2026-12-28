import fc from "fast-check";
import { expect, it } from "vitest";
import { AntigravitySchedules } from "../acp/antigravity-schedules";
import { dstRunCount } from "./helpers/dst-kit";

// agy 1.5.19 ends each model step with a usage_update and never says that it
// is now waiting for a timer. Two captured turns (contrived prompts) show the
// order: a step that ends on the agent's words leaves nothing running but the
// timers. A step of thoughts, or one that started another tool, goes on.

type Step =
  | { kind: "schedule"; id: number; seconds: number; cron: boolean }
  | { kind: "tool"; id: number }
  | { kind: "tool-overlap"; id: number }
  | { kind: "think" }
  | { kind: "say"; chunks: number; thinksFirst: boolean }
  | { kind: "fire" }
  | { kind: "prompt" };

function replay(steps: readonly Step[]): void {
  const published: Array<boolean | undefined> = [];
  const tracker = new AntigravitySchedules(({ summary }) => published.push(summary?.waiting));
  const oneShots = new Map<string, number>();
  const crons = new Set<string>();
  let now = 0;
  const send = (kind: string, update: Record<string, unknown> = {}) => tracker.observe(kind, update, ++now);
  const call = (id: string, name: string, status: string, rawInput?: object) =>
    send(status === "in_progress" ? "tool_call" : "tool_call_update", { toolCallId: id, name, status, rawInput });
  for (const [index, step] of steps.entries()) {
    // Whether the agent has yielded, with only its timers left to wake it.
    let yielded = false;
    if (step.kind === "schedule") {
      const id = `timer-${index}-${step.id}`;
      call(id, "schedule", "in_progress", step.cron ? { CronExpression: "*/5 * * * *" } : { DurationSeconds: step.seconds });
      if (step.cron) crons.add(id);
      else oneShots.set(id, now + step.seconds * 1000);
      // The agent may add words to this step or start another: either way the
      // next step settles it, so nothing is asserted between them.
      send("usage_update");
      continue;
    }
    if (step.kind === "tool" || step.kind === "tool-overlap") {
      const id = `tool-${index}-${step.id}`;
      call(id, "read_file", "in_progress");
      if (step.kind === "tool-overlap") {
        // Words and the end of the step can land while the tool still runs.
        send("agent_message_chunk");
        send("usage_update");
        expect({ index, waiting: tracker.summary?.waiting ?? false }).toEqual({ index, waiting: false });
      }
      call(id, "read_file", "completed");
    } else if (step.kind === "think") {
      send("agent_thought_chunk");
      send("usage_update");
    } else if (step.kind === "say") {
      if (step.thinksFirst) send("agent_thought_chunk");
      for (let chunk = 0; chunk < step.chunks; chunk++) send("agent_message_chunk");
      send("usage_update");
      yielded = oneShots.size > 0;
    } else if (step.kind === "fire") {
      const [id] = [...oneShots].sort((a, b) => a[1] - b[1])[0] ?? [];
      if (!id) continue;
      oneShots.delete(id);
      call(id, "schedule", "completed");
    } else {
      tracker.beginPrompt();
    }
    expect({ index, waiting: tracker.summary?.waiting ?? false }).toEqual({ index, waiting: yielded });
  }
  // The row redraws only when what it shows changes.
  expect(published.length).toBeLessThanOrEqual(steps.length * 3);
}

const schedule = (id: number, seconds: number): Step => ({ kind: "schedule", id, seconds, cron: false });
const say: Step = { kind: "say", chunks: 1, thinksFirst: false };

it("waits for the second of two timers after the first one fires", () =>
  replay([{ kind: "think" }, schedule(1, 15), schedule(2, 45), say, { kind: "fire" }, say, { kind: "fire" }, say]));
it("waits for a timer after using another tool", () =>
  replay([{ kind: "think" }, schedule(1, 25), { kind: "tool", id: 2 }, { ...say, chunks: 5 }, { kind: "fire" }, say]));

it("waits exactly when the agent has yielded to its timers", () => {
  const id = fc.integer({ min: 1, max: 3 });
  fc.assert(fc.property(fc.array(fc.oneof(
    fc.record({ kind: fc.constant("schedule" as const), id, seconds: fc.integer({ min: 1, max: 90 }), cron: fc.boolean() }),
    fc.record({ kind: fc.constantFrom("tool" as const, "tool-overlap" as const), id }),
    fc.constant({ kind: "think" as const }),
    fc.record({ kind: fc.constant("say" as const), chunks: fc.integer({ min: 1, max: 4 }), thinksFirst: fc.boolean() }),
    fc.constant({ kind: "fire" as const }),
    fc.constant({ kind: "prompt" as const }),
  ), { minLength: 2, maxLength: 24, size: "max" }), (steps) => replay(steps as Step[])), { numRuns: dstRunCount(20) });
});
