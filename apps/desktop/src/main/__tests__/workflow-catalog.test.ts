import { expect, it } from "vitest";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { eventRules } from "../workflows/workflow-events";

const graph: WorkflowGraph = {
  slug: "triage", id: "triage", version: 1, inputs: { issue: "number" },
  nodes: [{ id: "check", type: "match", path: "input.issue", op: "gt", value: 0, timeoutMs: 1000 }],
  edges: [{ from: "check", port: "true", exit: "done" }, { from: "check", port: "false", exit: "skip" }],
  limits: { maxIterations: 1, maxStepsPerRun: 2 },
};
const availability = { events: true, turn_completed: false, schedule: false, scriptPins: false };
const rule = {
  kind: "event", eventName: "github.issue.opened", enabled: true, input: {},
  match: { repo: "org/project" }, mapping: { issue: "number" },
};

it("accepts a catalog subscription exactly when its mapped graph input is type compatible", () => {
  expect(eventRules([rule], graph, availability)).toEqual([rule]);
  expect(() => eventRules([{ ...rule, mapping: { issue: "repo" } }], graph, availability)).toThrow();
});
