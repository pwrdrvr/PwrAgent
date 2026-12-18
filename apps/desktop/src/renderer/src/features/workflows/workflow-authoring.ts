import {
  workflowModelPin, validateWorkflowGraph, type WorkflowAction, type WorkflowGraph,
  type WorkflowNode, type WorkflowJsonSchema,
} from "@pwragent/shared/workflow-graph";
import type { WorkflowValues } from "@pwragent/shared/workflow-setup";

export type Edge = WorkflowGraph["edges"][number];
export const actions = {
  agent_turn: "Agent turn", script: "Script", tool: "Tool", decision: "Decision",
  model: "Raw LLM", extract: "Structured extraction", notify_operator: "Notify operator",
  get_pull_request: "Get pull request", add_issue_comment: "Comment on issue",
  create_issue: "Create issue", create_pull_request: "Create pull request",
};
export const kinds = {
  wait: "Wait", approval: "Approval", match: "Match", validate: "Validate",
  foreach: "For each", sub_workflow: "Sub-workflow", ...actions,
};
export type Kind = keyof typeof kinds;
const toolArgs = {
  notify_operator: { action: "send", title: "Review needed", body: "Check the latest workflow run." },
  get_pull_request: { number: 1 },
  add_issue_comment: { number: 1, body: "Review complete." },
  create_issue: { title: "Follow up on review", body: "" },
  create_pull_request: { title: "Review changes", head: "", draft: true },
};

export function answerSchema(): WorkflowJsonSchema {
  return { type: "object", properties: { summary: { type: "string" } }, required: ["summary"], additionalProperties: false };
}

export function newAction(kind: keyof typeof actions): WorkflowAction {
  switch (kind) {
    case "agent_turn": return { type: kind, selection: { worker: { kind: "unassigned" } },
      prompt: "Summarize the latest changes.", costUsd: 1, waitForCompletion: true };
    case "tool": return { type: kind, name: "get_forge_status", args: {} };
    case "script": return { type: kind, slug: "", args: {} };
    case "decision": return { type: kind, args: { name: "", input: "$input" }, path: "answers.0.choice", ports: ["yes", "no"] };
    case "model": case "extract": return {
      type: "script", slug: "workflow-model", pin: workflowModelPin, inference: "bounded",
      args: { data: "$input", maxTokens: 512, prompt: kind === "model" ? "Summarize the input."
        : 'Summarize the input. Return only a JSON object with a string field named "summary".' },
      ...(kind === "extract" && { answerJsonSchema: answerSchema() }),
    };
    default: return { type: "tool", name: kind, args: { ...toolArgs[kind] } };
  }
}

export function newNode(kind: Kind, nodes: WorkflowNode[]): WorkflowNode {
  const ids = new Set(nodes.map(node => node.id));
  let serial = 1;
  while (ids.has(kind + "-" + serial)) serial++;
  const base = { id: kind + "-" + serial, timeoutMs: 300000 };
  switch (kind) {
    case "approval": return { ...base, type: kind, message: "Proceed?", timeoutMs: 86400000 };
    case "match": return { ...base, type: kind, path: "input", op: "ne", value: null };
    case "validate": return { ...base, type: kind, path: "input", schema: { type: "object" } };
    case "wait": return { ...base, type: kind, when: "timer", delayMs: 1000 };
    case "foreach": return { ...base, type: kind, items: "input.items", concurrency: 1, failure: "collect", action: newAction("tool") };
    case "sub_workflow": return { ...base, type: kind, slug: "", version: 1, args: {} };
    default: return { ...base, ...newAction(kind) };
  }
}

export function nodePorts(node: WorkflowNode): string[] {
  switch (node.type) {
    case "decision": return node.ports;
    case "match": return ["true", "false"];
    case "approval": return ["approved", "rejected"];
    case "foreach": if (node.failure === "collect") return ["ok", "partial"];
  }
  return ["ok"];
}

function connect(from: string, port: string, onward?: Edge): Edge {
  return onward?.to ? { from, port, to: onward.to } : { from, port, exit: onward?.exit ?? port };
}

export function initialGraph(slug: string, kind: Kind): WorkflowGraph {
  const node = newNode(kind, []);
  return { id: slug, slug, version: 1, inputs: kind === "foreach" ? { items: "array" } : {},
    limits: { maxIterations: 5, maxStepsPerRun: 100, maxCostUsd: 5 },
    nodes: [node], edges: nodePorts(node).map(port => connect(node.id, port)) };
}

export const examples = {
  gate: "Release gate · branch on risk",
  review: "Review loop · wait for a decision",
  event: "Webhook · wait for a successful build",
  summary: "Extract a summary · bounded model",
};

export function exampleGraph(slug: string, name: keyof typeof examples): WorkflowGraph {
  if (name === "summary") return { ...initialGraph(slug, "extract"), inputs: { notes: "string" } };
  if (name === "event") return {
    ...initialGraph(slug, "wait"),
    nodes: [{ id: "build", type: "wait", when: "event", event: "webhook", timeoutMs: 3600000,
      filter: { "build.status": "success" }, alias: "result" }],
    edges: [{ from: "build", port: "ok", exit: "passed" }],
  };
  const gate = { id: "risk", type: "match", path: "input.risk", op: "gte", value: 5, timeoutMs: 1000 } as const;
  if (name === "gate") return {
    ...initialGraph(slug, "match"), inputs: { risk: "number" },
    nodes: [gate, { ...newNode("approval", []), id: "review" }],
    edges: [{ from: "risk", port: "true", to: "review" }, { from: "risk", port: "false", exit: "low-risk" },
      { from: "review", port: "approved", exit: "release" }, { from: "review", port: "rejected", exit: "hold" }],
  };
  return {
    ...initialGraph(slug, "wait"),
    nodes: [{ ...newNode("wait", []), id: "begin" },
      { type: "wait", id: "response", when: "event", event: "webhook", timeoutMs: 3600000, alias: "review" },
      { type: "match", id: "accepted", path: "aliases.review.payload.approved", op: "eq", value: true, timeoutMs: 1000 }],
    edges: [{ from: "begin", port: "ok", to: "response" }, { from: "response", port: "ok", to: "accepted" },
      { from: "accepted", port: "true", exit: "accepted" }, { from: "accepted", port: "false", to: "response" }],
  };
}

export function insertStep(graph: WorkflowGraph, edge: Edge, added: WorkflowNode): WorkflowGraph {
  const edges = graph.edges.map(item => item === edge ? { from: edge.from, port: edge.port, to: added.id } : item);
  edges.push(...nodePorts(added).map((port, i) => connect(added.id, port, i === 0 ? edge : undefined)));
  return { ...graph, nodes: [...graph.nodes, added], edges };
}

export function removeStep(graph: WorkflowGraph, id: string, onward: Edge): WorkflowGraph {
  const nodes = graph.nodes.filter(node => node.id !== id);
  const edges = graph.edges.filter(edge => edge.from !== id).map(edge =>
    edge.to === id ? connect(edge.from, edge.port, onward) : edge);
  return { ...graph, nodes, edges };
}

// Keep the original ordering and identities of unrelated edges. A decision
// rename changes its port in place, adding/removing a port uses name identity.
export function changeStep(graph: WorkflowGraph, before: WorkflowNode, after: WorkflowNode): WorkflowGraph {
  const ports = new Set(nodePorts(after));
  const rename = new Map<string, string>();
  if (before.type === "decision" && after.type === "decision" && before.ports.length === after.ports.length) {
    before.ports.forEach((port, index) => rename.set(port, after.ports[index]!));
  }
  const edges: Edge[] = [];
  for (const edge of graph.edges) {
    if (edge.from !== before.id) {
      edges.push(edge.to === before.id && after.id !== before.id ? { ...edge, to: after.id } : edge);
      continue;
    }
    const port = rename.get(edge.port) ?? edge.port;
    if (!ports.delete(port)) continue;
    if (after.type === "approval" && port === "rejected" && edge.to) {
      edges.push(connect(after.id, port));
      continue;
    }
    const next = edge.to === before.id ? { ...edge, to: after.id } : edge;
    edges.push({ ...next, from: after.id, port });
  }
  for (const port of ports) edges.push(connect(after.id, port));
  return { ...graph, edges, nodes: graph.nodes.map(node => node === before ? after : node) };
}

export function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.hasOwn(b, key) && equal((a as WorkflowValues)[key], (b as WorkflowValues)[key]));
}

export function groupRoutes(edges: Edge[]) {
  const byId = new Map<string, Edge[]>();
  for (const edge of edges) {
    const { from } = edge;
    const group = byId.get(from);
    if (group) group.push(edge);
    else byId.set(from, [edge]);
  }
  return byId;
}

export function publication(before: WorkflowGraph, next: WorkflowGraph) {
  const previous = groupRoutes(before.edges);
  const routes = groupRoutes(next.edges);
  const old = new Map(before.nodes.map(node => [node.id, node]));
  const changes: WorkflowValues[] = [];
  const order = [...old.keys()].filter(id => routes.has(id));
  for (const node of next.nodes) {
    const id = node.id;
    const change: WorkflowValues = { id };
    if (!old.has(id)) {
      order.push(id);
      change.insert = node;
    } else if (!equal(old.get(id), node)) change.node = node;
    if (!equal(previous.get(id), routes.get(id))) change.edges = routes.get(id)?.map(({ from: _from, ...edge }) => edge);
    if (Object.keys(change).length > 1) changes.push(change);
    old.delete(id);
  }
  for (const id of old.keys()) changes.push({ id, remove: true });
  if (!equal(order, next.nodes.map(node => node.id)) || !equal(before.limits, next.limits)
    || !equal(before.inputs, next.inputs) || !equal(before.setup, next.setup)
    || !changes.length || changes.length > 256) {
    return { operation: "workflow_upsert", args: { graph: next } } as const;
  }
  const only = changes.length === 1 && changes[0];
  return { operation: "workflow_patch_node", args: { slug: before.slug, version: before.version,
    ...(only && only.node && !only.edges ? { node: only.node } : { changes }) } } as const;
}

export function validateDraft(graph: WorkflowGraph, json?: string, tasksAvailable = true) {
  try {
    const value = json === undefined ? graph : JSON.parse(json);
    const candidate = validateWorkflowGraph(value, tasksAvailable);
    if (candidate.id !== graph.id || candidate.slug !== graph.slug || candidate.version !== graph.version) {
      throw Error("Keep the workflow ID, slug and version unchanged.");
    }
    return { candidate, error: "" };
  } catch (error) {
    return { candidate: undefined, error: error instanceof Error ? error.message : "Check the workflow definition." };
  }
}

// Offer only producers that every route to the selected consumer passes.
// Run on request (never per argument field). The owner still validates the
// completed graph, including references entered manually.
export function referenceOptions(graph: WorkflowGraph, node: WorkflowNode) {
  const choices = ["$input", ...Object.entries(graph.inputs).map(([name, type]) => "$input." + name + ":" + type),
    ...Object.keys(graph.setup ?? {}).map(key => "$setup." + key)];
  if (node.type === "foreach") choices.push("$item");
  const edges = groupRoutes(graph.edges);
  function reachedWithout(id?: string) {
    const reached = new Set<string>();
    if (graph.nodes[0]!.id !== id) reached.add(graph.nodes[0]!.id);
    for (const step of reached) {
      if (step === node.id) return true;
      for (const edge of edges.get(step) ?? []) if (edge.to && edge.to !== id) reached.add(edge.to);
    }
    return false;
  }
  if (!reachedWithout()) return choices;
  for (const producer of graph.nodes) {
    if (producer === node || reachedWithout(producer.id)) continue;
    const path = producer.alias ? "$aliases." + producer.alias : "$nodes." + producer.id;
    choices.push(path);
    if (producer.type === "agent_turn" || producer.type === "script") {
      const fields = producer.type === "agent_turn" ? producer.answerSchema : undefined;
      for (const [field, type] of Object.entries(fields ?? {})) choices.push(path + ".answer." + field + ":" + type);
      for (const field of Object.keys(producer.answerJsonSchema?.properties ?? {})) {
        if (/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(field)) choices.push(path + ".answer." + field);
      }
    }
  }
  return choices;
}
