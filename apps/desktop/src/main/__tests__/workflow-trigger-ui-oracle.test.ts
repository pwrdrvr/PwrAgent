import { expect, it } from "vitest";
import { workflowEventCatalog, type WorkflowCatalogRule } from "@pwragent/shared/workflow-event-catalog";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowEventRule } from "@pwragent/shared/workflow-setup";
import { allowsIncomingEvents, eventExample, eventRequest, parseEventRules } from "../../renderer/src/features/workflows/workflow-event-draft";
import { testEvent } from "../workflows/workflow-event-match";
import { eventRules } from "../workflows/workflow-events";
import { checkWorkflowData } from "../workflows/workflow-setup";

const graph: WorkflowGraph = {
  slug: "triage", id: "triage", version: 1, inputs: {},
  nodes: [{ id: "check", type: "match", path: "input.n", op: "eq", value: 1, timeoutMs: 1000 }],
  edges: [], limits: { maxIterations: 1, maxStepsPerRun: 1 },
};
const availability = { events: true, turn_completed: true, inbound_message: true, schedule: false, scriptPins: true };
const base: WorkflowCatalogRule = { kind: "event", eventName: "webhook", enabled: true, input: {} };

function preview(rule: WorkflowCatalogRule, inputs: WorkflowGraph["inputs"] = {}) {
  const definition = { ...graph, inputs };
  const sample = eventExample(rule, inputs);
  const request = eventRequest("test", [rule], inputs, 1, sample);
  const rules = eventRules(request.triggers, definition, availability);
  expect(testEvent(definition, rules, request.sample)).toEqual({ matched: true, index: 0, inputs: Object.keys(inputs) });
  return sample;
}

it("can pause legacy message and completion rules with owner-valid max_tokens inputs", () => {
  const input = { max_tokens: 42 };
  const inputs = { max_tokens: "number" as const };
  const rows: WorkflowEventRule[] = [
    { kind: "turn_completed", turnId: "task", input, enabled: false },
    { kind: "inbound_message", platform: "telegram", conversationId: "room", actorId: "user", input, enabled: false },
  ];
  checkWorkflowData(rows);
  expect(eventRules(rows, { ...graph, inputs }, availability)).toEqual(rows);
  expect(parseEventRules(JSON.stringify(rows))).toEqual(rows);
  expect(eventRequest("save", rows, inputs, 1).triggers).toEqual(rows);
  expect(() => eventRequest("save", [{ ...rows[0]!, input: { access_token: "x" } }], {}, 1)).toThrow(/credentials/);
  expect(() => eventRequest("save", [{ ...base, input }], inputs, 1)).toThrow(/credentials/);
});

it.each(workflowEventCatalog.map(({ name }) => name))("the owner accepts and matches the generated %s example", eventName => {
  preview({ ...base, eventName, ...(eventName.startsWith("app.row.") && { match: { appId: "inbox" } }) });
});

it("keeps webhook action typed and synchronizes task status, model and row aliases", () => {
  preview({ ...base, schema: { action: "boolean" } });
  preview({ ...base, schema: { action: "number" } });
  preview({ ...base, eventName: "swarm:task.updated", match: { where: { taskId: "triage", "after.status": "done" } } });
  preview({ ...base, eventName: "app.row.updated", match: { appId: "jobs", where: { rowId: "abc" } } });
});

it("keeps indexed mappings and equality filters inside actual payload arrays", () => {
  const { payload } = preview({ ...base, eventName: "github.issue.opened", mapping: { first: "labels.0" },
    match: { where: { "labels.1": "urgent" } } }, { first: "string" });
  expect(payload.labels).toEqual(["example", "urgent"]);
  preview({ ...base, schema: { "items.0.name": "string", items: "array" },
    filter: { body: { "items.1.name": ["x", "y"] } } });
  preview({ ...base, schema: { "outer.items.0.name": "string", "outer.items": "array" } });
  preview({ ...base, eventName: "github.issue.opened", mapping: { second: "labels.1" },
    match: { label: "urgent" } }, { second: "string" });
});

it("gives the same eligibility guidance as the owner for restricted and pinned nodes", () => {
  const script = { id: "script", type: "script" as const, slug: "check", pin: { revision: "a".repeat(64) }, timeoutMs: 1000 };
  const nodes: WorkflowGraph["nodes"] = [
    ...graph.nodes, script, { ...script, inference: "bounded" }, { ...script, pin: undefined },
    { ...script, slug: "dreaming-cleanup" }, { ...script, slug: "workflow-preflight" },
    { id: "tool", type: "tool", name: "lookup", timeoutMs: 1000 },
    { id: "agent", type: "agent_turn", target: { agent: "a" }, prompt: "Review", costUsd: 1, timeoutMs: 1000 },
    { id: "approval", type: "approval", message: "OK?", timeoutMs: 1000 },
  ];
  for (const node of nodes) {
    for (const scriptPins of [true, false]) {
      const definition = { ...graph, nodes: [node] };
      const check = () => eventRules([base], definition, { ...availability, scriptPins });
      if (allowsIncomingEvents(definition, scriptPins)) expect(check).not.toThrow();
      else expect(check).toThrow();
    }
  }
});
