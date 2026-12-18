import fc from "fast-check";
import { expect, it } from "vitest";
import { validateWorkflowGraph, validateWorkflowValue } from "../workflow-graph";

const schema = {
  type: "object", required: ["data"], additionalProperties: false,
  properties: { data: { type: "array", items: { type: "integer", minimum: 0, maximum: 4 }, minItems: 1 } },
} as const;
const graph = (fields: object) => ({
  id: "g", slug: "g", version: 1, inputs: {}, limits: { maxStepsPerRun: 10, maxIterations: 2 },
  nodes: [{ id: "n", timeoutMs: 500, ...fields }], edges: [{ from: "n", port: "ok", exit: "done" }],
});

it("accepts exactly nonempty lists of integers in range inside a closed answer", () => {
  fc.assert(fc.property(fc.array(fc.oneof(fc.integer({ min: -1, max: 6 }), fc.constant(1.5)), { maxLength: 5 }), data => {
    let valid = true;
    try { validateWorkflowValue({ data }, schema); } catch { valid = false; }
    expect(valid).toBe(data.length > 0 && data.every(x => [0, 1, 2, 3, 4].includes(x)));
  }));
});

it("admits a typed subscription, a retryable read and a validation node", () => {
  for (const node of [
    { type: "wait", when: "event", event: "github.issue.opened", filter: { repo: "org/project" } },
    { type: "wait", when: "event", event: "webhook", filter: { before: null } },
    { type: "wait", when: "event", event: "app.row.updated", filter: { "before.value": null } },
    { type: "tool", name: "get_pull_request", retry: { maxAttempts: 2, delayMs: 1, backoff: "static" } },
    { type: "validate", path: "input", schema },
  ]) expect(validateWorkflowGraph(graph(node))).toEqual(graph(node));
});

it("rejects unsupported JSON keywords, unsafe effects, invalid bounds and untyped event paths", () => {
  const retry = { maxAttempts: 3, delayMs: 20, backoff: "linear" };
  const read = { type: "tool", name: "get_commit_checks" };
  for (const fields of [
    { type: "validate", path: "input", schema: { type: "object", pattern: "x" } },
    { type: "validate", path: "input", schema: { type: "array", items: { type: "number", minimum: 3, maximum: 2 } } },
    { type: "wait", when: "event", event: "webhook", filter: { "x.constructor": true } },
    { type: "wait", when: "event", event: "github.issue.opened", filter: { number: "1" } },
    { type: "wait", when: "event", event: "invented" },
    { type: "wait", when: "event", event: "app.row.updated", filter: { before: null } },
    { type: "tool", name: "notify_operator", retry },
    { type: "script", slug: "script", retry },
    { type: "agent_turn", prompt: "ask", target: { agent: "helper" }, costUsd: 1, retry },
    { type: "foreach", action: { ...read, retry }, items: "input", concurrency: 2, failure: "fail" },
    { ...read, retry: { ...retry, maxAttempts: 11 } },
    { ...read, retry: { ...retry, delayMs: 0 } },
  ]) expect(() => validateWorkflowGraph(graph(fields))).toThrow();
});

it("keeps the minimized zero case, counts Unicode scalars and enforces nested required fields", () => {
  validateWorkflowValue({ data: [0] }, schema);
  validateWorkflowValue("🌐", { type: "string", maxLength: 1 });
  for (const value of [{}, { data: [1], extra: false }, { data: ["1"] }, { data: [] }]) {
    expect(() => validateWorkflowValue(value, schema)).toThrow();
  }
});
