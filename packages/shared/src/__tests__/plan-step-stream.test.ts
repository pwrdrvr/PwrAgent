import { describe, expect, it } from "vitest";
import type { AgentEvent } from "../contracts/agent";
import type { AppServerThreadPlanStep } from "../contracts/normalized-app-server";
import { markPlanSteps, PlanStepStream, type PlanStreamFrame } from "../plan-step-stream";

function update(steps: AppServerThreadPlanStep[], instanceId = "owner"): AgentEvent {
  return { backend: "claude", federationTarget: { scope: "remote", instanceId }, notification: {
    method: "turn/plan/updated", params: { threadId: "thread", turnId: "turn", plan: { steps } },
  } };
}

function wireCopy(frame: PlanStreamFrame): PlanStreamFrame {
  return JSON.parse(JSON.stringify(frame)) as PlanStreamFrame;
}

const row = (step: string): AppServerThreadPlanStep => ({ step, status: "pending" });

describe("live checklist delivery", () => {
  it("reconstructs the authoritative list across interest changes, edits and empty snapshots", () => {
    const sender = new PlanStepStream();
    const receiver = new PlanStepStream();
    let steps = [row("first"), row("second")];
    markPlanSteps(steps);
    const initial = sender.encode(update(steps));
    const late = new PlanStepStream();
    const lateReceiver = new PlanStepStream();
    expect(receiver.decode(wireCopy(initial))).toEqual(update(steps));
    for (const [index, remove, items, delivered] of [
      [0, 1, [row("renamed")], true],
      [1, 0, [row("insert")], false],
      [1, 1, [], true],
      [0, 1, [], true],
      [0, 1, [], true],
      [0, 0, [row("new")], true],
    ] as const) {
      const previous = steps;
      steps = previous.slice();
      steps.splice(index, remove, ...items);
      markPlanSteps(steps, previous, { index, remove });
      if (!delivered) continue;
      const event = update(steps);
      for (const [encode, decode] of [[sender, receiver], [late, lateReceiver]]) {
        const frame = wireCopy(encode.encode(event));
        expect(decode.decode(frame)).toEqual(event);
        expect(decode.decode(frame)).toBeUndefined();
      }
    }
  });

  it("requires a new baseline after a lost frame, owner change or eviction", () => {
    const sender = new PlanStepStream();
    const receiver = new PlanStepStream();
    const first = [row("a")];
    const second = [...first, row("b")];
    const third = [...second, row("c")];
    markPlanSteps(first);
    markPlanSteps(second, first, { index: 1, remove: 0 });
    markPlanSteps(third, second, { index: 2, remove: 0 });
    receiver.decode(wireCopy(sender.encode(update(first))));
    sender.encode(update(second));
    const missed = wireCopy(sender.encode(update(third)));
    expect(missed.planSplice).toBeDefined();
    expect(receiver.decode(missed)).toBeUndefined();
    expect(receiver.decode({ ...missed, federationTarget: { scope: "remote", instanceId: "other" } })).toBeUndefined();
    const full = new PlanStepStream().encode(update(third));
    expect(new PlanStepStream().decode(wireCopy(full))).toEqual(update(third));
    for (let id = 0; id < 32; id++) sender.encode(update(first, String(id)));
    const fourth = [...third, row("d")];
    markPlanSteps(fourth, third, { index: 3, remove: 0 });
    const afterEviction = sender.encode(update(fourth));
    expect(afterEviction.planSplice).toBeUndefined();
    expect(receiver.decode(wireCopy(afterEviction))).toEqual(update(fourth));
  });
});
