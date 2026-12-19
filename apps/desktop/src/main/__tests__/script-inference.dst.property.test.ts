import fc from "fast-check";
import { expect, it } from "vitest";
import { ScriptCursor } from "@pwragent/owner-core/script-runtime";
import type { ScriptRunRecord } from "@pwragent/shared/scripts";
import { scriptDispatch } from "../scripts/script-dispatch";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const requests = {
  "agent.prompt": { prompt: "classify" },
  "decisions.invoke": { decisionId: "example", input: {} },
  "decisions.invokeBatch": { decisionId: "example", inputs: [{}] },
  "decisions.classify": { definition: {}, inputs: [{}] },
};

it("admits only the first single inference before cancellation, even across rejection and delayed replies", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), async (scheduler, reject) => {
    const controller = new AbortController();
    const record: ScriptRunRecord = {
      runId: "run", slug: "test", version: 1, status: "failed", durationMs: 0, logs: [],
      agentPromptCount: 0, decisionCallCount: 0, toolCallCount: 0,
    };
    const actual: string[] = [];
    const estimates: number[] = [];
    const atAdmission: number[] = [];
    const expected: string[] = [];
    const invoke = async (operation: string) => {
      actual.push(operation);
      atAdmission.push(...estimates);
      await scheduler.schedule(Promise.resolve(), "reply");
      if (reject) throw Error("offline");
      return "answer";
    };
    const dispatch = scriptDispatch({ agentPrompt: true, decisions: true }, {
      project: "project", workflow: true, reportSpend: usage => estimates.push(usage.estimatedMicros),
      tool: async () => { throw Error("unexpected tool"); },
      decision: () => invoke("decision"), prompt: () => invoke("prompt"),
    }, new ScriptCursor("test"), record, controller.signal, Infinity);
    const calls = (Object.keys(requests) as (keyof typeof requests)[]).map(async op => {
      await scheduler.schedule(Promise.resolve(), op);
      if (!controller.signal.aborted && !expected.length && !("inputs" in requests[op])) {
        expected.push(op === "agent.prompt" ? "prompt" : "decision");
      }
      try {
        await dispatch(op, requests[op]);
      } catch {
        // Admission is the observable effect, including a failed host call.
      }
    });
    calls.push(scheduler.schedule(Promise.resolve(), "cancel").then(() => controller.abort()));
    let done = false;
    const all = Promise.all(calls).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await all;
    expect(actual).toEqual(expected);
    expect(atAdmission).toEqual(expected.map(op => op === "prompt" ? 100_000 : 1000));
    expect(record.agentPromptCount + record.decisionCallCount).toBe(expected.length);
  }), { numRuns: dstRunCount(25) });
});

it("denies both inference types when an earlier worker already consumed the workflow allowance", () => {
  const record: ScriptRunRecord = {
    runId: "method", slug: "counter", version: 2, status: "failed", durationMs: 0, logs: [],
    agentPromptCount: 0, decisionCallCount: 0, toolCallCount: 0,
  };
  const unexpected = () => { throw Error("second admission"); };
  const dispatch = scriptDispatch({ agentPrompt: true, decisions: true }, {
    project: "project", workflow: true, workflowInferenceUsed: true, reportSpend: unexpected,
    tool: unexpected, decision: unexpected, prompt: unexpected,
  }, new ScriptCursor("test"), record, new AbortController().signal, Infinity);
  expect(() => dispatch("agent.prompt", requests["agent.prompt"])).toThrow("capability denied");
  expect(() => dispatch("decisions.invoke", requests["decisions.invoke"])).toThrow("capability denied");
  expect(record.agentPromptCount + record.decisionCallCount).toBe(0);
});
