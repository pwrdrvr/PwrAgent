import fc from "fast-check";
import { expect, it } from "vitest";
import {
  patchWorkflowGraph, validateWorkflowGraph, type WorkflowGraph, type WorkflowNode,
} from "@pwragent/shared/workflow-graph";
import {
  changeStep, equal, exampleGraph, examples, groupRoutes, initialGraph, insertStep,
  kinds, newNode, publication, referenceOptions, removeStep, validateDraft, type Kind,
} from "../workflow-authoring";
import { WorkflowRead } from "../workflow-draft";

it.each(Object.keys(examples) as (keyof typeof examples)[])("validates the %s example and preserves it through advanced editing", name => {
  const graph = exampleGraph("release", name);
  expect(validateDraft(graph, JSON.stringify(graph)).candidate).toStrictEqual(graph);
  expect(validateDraft(graph, JSON.stringify({ ...graph, version: 7 })).candidate).toBeUndefined();
});

function configured(kind: Kind, nodes: WorkflowNode[]) {
  const node = newNode(kind, nodes);
  if (node.type === "script" && !node.slug) node.slug = "read";
  if (node.type === "sub_workflow") node.slug = "sub";
  if (node.type === "decision") node.args.name = "review";
  if (node.type === "tool" && node.name === "create_pull_request") node.args!.head = "feature";
  return node;
}

function publishedGraph(base: WorkflowGraph, next: WorkflowGraph) {
  const command = publication(base, next);
  return command.operation === "workflow_upsert" ? validateWorkflowGraph(command.args.graph)
    : patchWorkflowGraph(base, command.args);
}

it.each(Object.keys(kinds) as Kind[])("round-trips a %s insertion through the owner and reconnects the original route", kind => {
  const graph = initialGraph("g", "approval");
  graph.inputs.items = "array";
  const added = configured(kind, graph.nodes);
  const draft = insertStep(graph, graph.edges[0]!, added);
  const next = { ...draft, version: 2 };
  expect(validateDraft(draft).candidate).toEqual(draft);
  const command = publication(graph, next);
  expect(command.operation).toBe("workflow_patch_node");
  const saved = patchWorkflowGraph(graph, command.args);
  expect(saved).toStrictEqual(next);
  const onward = draft.edges.find(edge => edge.from === added.id)!;
  expect(removeStep(draft, added.id, onward)).toEqual(graph);
});

it("preserves all prior named routes and owner validity through generated branch edits", () => {
  fc.assert(fc.property(fc.array(fc.tuple(fc.constantFrom("decision", "foreach", "match", "wait", "approval"), fc.nat()),
    { minLength: 1, maxLength: 6 }), steps => {
    const base = initialGraph("g", "wait");
    base.inputs.items = "array";
    let graph = base;
    for (const [kind, index] of steps) {
      const usable = graph.edges.filter(edge => edge.port !== "rejected");
      const edge = usable[index % usable.length]!;
      const added = configured(kind, graph.nodes);
      const previous = graph;
      graph = insertStep(graph, edge, added);
      if (added.type === "decision") graph = changeStep(graph, added, { ...added, ports: ["allow", "deny"] });
      expect(validateWorkflowGraph(graph)).toBe(graph);
      const continuation = graph.edges.find(route => route.from === added.id)!;
      expect(continuation.to ?? continuation.exit).toBe(edge.to ?? edge.exit);
      expect(graph.edges.filter(route => route.from !== added.id && route.to !== added.id))
        .toEqual(previous.edges.filter(route => route !== edge));
    }
    const next = { ...graph, version: 2 };
    expect(publishedGraph(base, next)).toStrictEqual(next);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 30) });
});

it("ignores object key order after clearing and retyping an alias, preserving array order", () => {
  const node = { alias: "output", ...newNode("wait", []) };
  const { alias, ...without } = node;
  expect(equal(node, { ...without, alias })).toBe(true);
  expect(equal([node, without], [without, node])).toBe(false);
});

it("publishes exactly the requested entry, metadata and limits on full edits", () => {
  const base = exampleGraph("g", "gate");
  const next = { ...base, inputs: { ...base.inputs, count: "number" as const }, version: 2 };
  expect(publication(base, next)).toEqual({ operation: "workflow_upsert", args: { graph: next } });
});

it("admits only the latest owner validation or script page after edits and late failures", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), async (scheduler, cancel, fail) => {
    const read = new WorkflowRead();
    const observed: string[] = [];
    const load = (name: string, reject: boolean) => read.load(scheduler.schedule(Promise.resolve(name)).then(value => {
      if (reject) throw Error(value);
      return value;
    }), value => observed.push(value), error => observed.push(String(error)));
    const jobs = [load("v1", true), load("v2", false), load("v3", fail)];
    if (cancel) read.invalidate();
    await scheduler.waitAll();
    await Promise.all(jobs);
    expect(observed).toEqual(cancel ? [] : [fail ? "Error: v3" : "v3"]);
  }), { numRuns: Number(process.env.MBT_RUNS ?? 30) });
});

it.each([32, 64, 128])("indexes %i steps by reading each edge once", size => {
  let reads = 0;
  const edges = Array.from({ length: size }, (_, i) => ({
    get from() { reads++; return String(i); }, port: "ok", exit: "done",
  }));
  expect(groupRoutes(edges).size).toBe(size);
  expect(reads).toBe(size);
});

it("renaming both decision ports on the first wait preserves the original ok exit", () => {
  const base = initialGraph("g", "wait");
  const node = configured("decision", base.nodes);
  if (node.type !== "decision") throw Error("Expected decision");
  const draft = insertStep(base, base.edges[0]!, node);
  const result = changeStep(draft, node, { ...node, ports: ["allow", "deny"] });
  expect(result.edges.slice(1)).toEqual([
    { from: node.id, port: "allow", exit: "ok" },
    { from: node.id, port: "deny", exit: "no" },
  ]);
});

it.each([true, false])("offers only aliases admitted by the owner when branches rejoin (bypass %s)", bypass => {
  const graph = initialGraph("g", "match");
  const producer = { ...newNode("wait", []), alias: "result" };
  const first = insertStep(graph, graph.edges[0]!, producer);
  const consumer = newNode("tool", first.nodes);
  const next = insertStep(first, first.edges[2]!, consumer);
  next.edges[1] = { from: graph.nodes[0]!.id, port: "false", to: bypass ? consumer.id : producer.id };
  const options = referenceOptions(next, consumer);
  const withAlias = { ...next, nodes: next.nodes.map(node => node === consumer ? { ...node, args: { value: "$aliases.result" } } : node) };
  expect(options.includes("$aliases.result")).toBe(!bypass);
  expect(!!validateDraft(withAlias).candidate).toBe(!bypass);
});

it("keeps dependencies on a renamed producer when its old ID is reused", () => {
  const base = initialGraph("g", "tool");
  const nodes: WorkflowNode[] = [
    base.nodes[0]!,
    { type: "match", id: "test", timeoutMs: 50, path: "nodes.tool-1.list", op: "ne", value: "$nodes.tool-1" },
    { type: "validate", id: "check", timeoutMs: 50, path: "nodes.tool-1", schema: { type: "object" } },
    { type: "foreach", id: "each", timeoutMs: 50, items: "nodes.tool-1.list", concurrency: 1, failure: "fail",
      action: { type: "tool", name: "read", args: { list: [{ input: "$nodes.tool-1.list:array" }] } } },
    { type: "agent_turn", id: "review", timeoutMs: 50, template: "summary", target: { agent: "bot" }, costUsd: 1,
      vars: { value: "$nodes.tool-1", other: "$nodes.tool-10" } },
    { type: "wait", when: "turn_completed", turnId: "$nodes.tool-1.turnId", id: "watch", timeoutMs: 50 },
    { type: "tool", id: "tool-10", timeoutMs: 50, name: "read", args: { text: "literal $nodes.tool-1" } },
  ];
  const graph = { ...base, nodes, edges: nodes.flatMap((node, i) => [
    { from: node.id, port: i === 1 ? "true" : "ok", ...(nodes[i + 1] ? { to: nodes[i + 1]!.id } : { exit: "done" }) },
    ...i === 1 ? [{ from: node.id, port: "false", exit: "stop" }] : [],
  ]) };
  validateWorkflowGraph(graph);
  const cleared = changeStep(graph, nodes[0]!, { ...nodes[0]!, id: "" });
  const renamed = changeStep(cleared, cleared.nodes[0]!, { ...nodes[0]!, id: "source" });
  const reused = newNode("tool", renamed.nodes);
  expect(reused.id).toBe("tool-1");
  const next = insertStep(renamed, renamed.edges.at(-1)!, reused);
  validateWorkflowGraph(next);
  expect(next.nodes[6]).toBe(nodes[6]);
  expect(next.nodes.slice(1, 7)).toMatchObject([
    { path: "nodes.source.list", value: "$nodes.tool-1" }, { path: "nodes.source" },
    { items: "nodes.source.list", action: { args: { list: [{ input: "$nodes.source.list:array" }] } } },
    { vars: { value: "$nodes.source", other: "$nodes.tool-10" } }, { turnId: "$nodes.source.turnId" },
    { args: { text: "literal $nodes.tool-1" } },
  ]);
});

it("saves the exact reviewed edge array even when the first change is a node edit", () => {
  const base = exampleGraph("g", "gate");
  const nodes = base.nodes.map(node => ({ ...node, timeoutMs: 2000 }));
  const edges = [base.edges[0]!, base.edges[2]!, base.edges[1]!, base.edges[3]!];
  const next = { ...base, version: 2, nodes, edges };
  expect(publishedGraph(base, next)).toStrictEqual(next);
  expect(publishedGraph({ ...base, edges }, next)).toStrictEqual(next);
});

it.each(["decision", "create_pull_request"] as const)("blocks incomplete %s actions in steps and loops", kind => {
  const base = initialGraph("g", kind);
  const loop = initialGraph("g", "foreach");
  const action = base.nodes[0]!;
  if (action.type !== "decision" && action.type !== "tool") throw Error("Expected action");
  const { id: _id, timeoutMs: _timeout, ...nested } = action;
  const inside = { ...loop, nodes: loop.nodes.map(n => n.type === "foreach" ? { ...n, action: nested } : n) };
  for (const graph of [base, inside]) {
    expect(validateDraft(graph).candidate).toBeUndefined();
    expect(validateDraft(graph, JSON.stringify(graph)).candidate).toBeUndefined();
  }
});
