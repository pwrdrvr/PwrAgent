import {
  patchWorkflowGraph, workflowModelPin, validateWorkflowGraph, workflowWaitsForEvent, type WorkflowAction, type WorkflowGraph,
  type WorkflowNode, type WorkflowJsonSchema,
} from "@pwragent/shared/workflow-graph";
import type { ScriptSummary } from "@pwragent/shared/script-workbench";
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

// Follow the same binding sites as validateWorkflowGraph. In particular, a
// match value is literal and a decision path belongs to the service response.
function renameProducer(node: WorkflowNode, from: string, to: string): WorkflowNode {
  const prefix = "nodes." + from;
  function path(value: string) {
    if (value === prefix || value.startsWith(prefix + ".") || value.startsWith(prefix + ":")) {
      return "nodes." + to + value.slice(prefix.length);
    }
    return value;
  }
  function bindings(value: unknown): unknown {
    if (typeof value === "string" && value.startsWith("$")) return "$" + path(value.slice(1));
    if (!value || typeof value !== "object") return value;
    // Draft history shares untouched argument subtrees between keystrokes.
    if (Array.isArray(value)) {
      const next = value.map(bindings);
      return next.some((item, index) => item !== value[index]) ? next : value;
    }
    let next: WorkflowValues | undefined;
    for (const [key, part] of Object.entries(value)) {
      const replacement = bindings(part);
      if (!Object.is(replacement, part)) {
        next ??= { ...value };
        next[key] = replacement;
      }
    }
    return next ?? value;
  }
  function action<T extends WorkflowNode | WorkflowAction>(step: T): T {
    if (step.type === "agent_turn" && step.vars) {
      const vars = bindings(step.vars);
      if (vars !== step.vars) return { ...step, vars };
    }
    if ("args" in step && step.args) {
      const args = bindings(step.args);
      if (args !== step.args) return { ...step, args };
    }
    return step;
  }
  switch (node.type) {
    case "match": case "validate": return { ...node, path: path(node.path) };
    case "foreach": return { ...node, items: path(node.items), action: action(node.action) };
    case "wait": return node.when === "event" ? node : bindings(node) as WorkflowNode;
    default: return action(node);
  }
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
  const nodes = graph.nodes.map(node => {
    const updated = node === before ? after : node;
    return before.id === after.id ? updated : renameProducer(updated, before.id, after.id);
  });
  return { ...graph, edges, nodes };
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
  for (const node of next.nodes) {
    const id = node.id;
    const change: WorkflowValues = { id };
    if (!old.has(id)) {
      change.insert = node;
    } else if (!equal(old.get(id), node)) change.node = node;
    if (!equal(previous.get(id), routes.get(id))) change.edges = routes.get(id)?.map(({ from: _from, ...edge }) => edge);
    if (Object.keys(change).length > 1) changes.push(change);
    old.delete(id);
  }
  for (const id of old.keys()) changes.push({ id, remove: true });
  if (changes.length && changes.length <= 256) {
    const only = changes.length === 1 && changes[0];
    const args = { slug: before.slug, version: before.version,
      ...(only && only.node && !only.edges ? { node: only.node } : { changes }) };
    // Owner patches group outgoing routes by source. Only use one when it
    // reproduces the entire reviewed graph, including array order.
    try {
      if (equal(patchWorkflowGraph(before, args), next)) return { operation: "workflow_patch_node", args } as const;
    } catch {
      // The new steps can depend on inputs or setup absent from the old version.
    }
  }
  return { operation: "workflow_upsert", args: { graph: next } } as const;
}

export type ScriptPicks = ReadonlyMap<string, ScriptSummary>;

export function pickedScript(node: Extract<WorkflowAction, { type: "script" }>, picks?: ScriptPicks) {
  const item = node.pin && picks?.get(node.pin.revision);
  return item?.slug === node.slug ? item : undefined;
}

export function workflowActions(item?: ScriptSummary) {
  return item?.services?.actions.filter(action => action.expose?.includes("workflow"));
}

function checkPreset(node: WorkflowNode, capabilityFree: boolean, picks?: ScriptPicks) {
  const action = node.type === "foreach" ? node.action : node;
  const missing = (v: unknown) => typeof v !== "string" || !v.trim();
  if (action.type === "decision") {
    const { name, decisionId, definition } = action.args;
    if (definition === undefined && missing(name ?? decisionId)) throw Error(node.id + " needs a decision name or ID.");
    if (definition && !Object.keys(definition).length) throw Error(node.id + " needs a decision definition.");
  }
  if (action.type === "tool" && action.name === "create_pull_request"
    && (missing(action.args?.head) || missing(action.args?.title))) {
    throw Error(node.id + " needs a pull request title and head branch.");
  }
  if (action.type !== "script") return;
  const picked = pickedScript(action, picks);
  const model = action.slug === "workflow-model" && action.pin?.revision === workflowModelPin.revision;
  const capabilities = picked?.capabilities;
  if (capabilityFree && (model || picked?.services
    || Object.values(capabilities ?? {}).some(v => Array.isArray(v) ? v.length : !!v))) {
    throw Error(node.id + " must be a capability-free script without services when waiting for events.");
  }
  if ((model || capabilities?.agentPrompt || capabilities?.decisions) && !action.inference) {
    throw Error(node.id + " requires bounded inference. Enable it on the pinned script.");
  }
  if (model && missing(action.args?.prompt)) throw Error(node.id + " needs a model prompt.");
  const actions = workflowActions(picked);
  if (!actions) return;
  if (!actions.length) throw Error(node.id + " has no actions exposed to workflows. Choose another script.");
  const name = action.args?.action;
  if (typeof name !== "string" || (!name.startsWith("$") && !actions.some(item => item.name === name))) {
    throw Error(node.id + " needs a service action exposed to workflows.");
  }
}

export function validateDraft(graph: WorkflowGraph, json?: string, tasksAvailable = true, picks?: ScriptPicks) {
  try {
    const value = json === undefined ? graph : JSON.parse(json);
    const candidate = validateWorkflowGraph(value, tasksAvailable);
    if (candidate.id !== graph.id || candidate.slug !== graph.slug || candidate.version !== graph.version) {
      throw Error("Keep the workflow ID, slug and version unchanged.");
    }
    const capabilityFree = workflowWaitsForEvent(candidate);
    for (const node of candidate.nodes) checkPreset(node, capabilityFree, picks);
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
