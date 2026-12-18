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
  return node;
}

function byPort(graph: WorkflowGraph) {
  return { ...graph, edges: Object.fromEntries(graph.edges.map(edge => [edge.from + "." + edge.port, edge])) };
}

it.each(Object.keys(kinds) as Kind[])("round-trips a %s insertion through the owner and reconnects the original route", kind => {
  const graph = initialGraph("g", "approval");
  graph.inputs.items = "array";
  const added = configured(kind, graph.nodes);
  const draft = insertStep(graph, graph.edges[0]!, added);
  const next = { ...draft, version: 2 };
  const command = publication(graph, next);
  expect(command.operation).toBe("workflow_patch_node");
  const saved = patchWorkflowGraph(graph, command.args);
  expect(byPort(saved)).toEqual(byPort(next));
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
    expect(byPort(patchWorkflowGraph(base, publication(base, next).args))).toEqual(byPort(next));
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
