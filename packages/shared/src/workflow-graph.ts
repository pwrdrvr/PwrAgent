import { factoryPrompt } from "./factory-prompts";
import { isSavedPromptName } from "./saved-prompts";
import { parseFactorySelection, type FactorySelection, parseTurnRouteContext } from "./turn-routing";
import { validateSetupSchema, type WorkflowPin, type WorkflowSchema } from "./workflow-setup";
import type { AppServerBackendKind } from "./contracts/normalized-app-server";
import { isAppServerBackendKind } from "./contracts/navigation";

import { validWorkflowEventPath, workflowEventCatalog } from "./workflow-event-catalog";
import { assertWorkflowSchema, validateWorkflowValue, type WorkflowJsonSchema } from "./workflow-json-schema";

export { assertWorkflowSchema, validateWorkflowValue, type WorkflowJsonSchema };
export const workflowRetryTools: readonly string[] = [
  "get_pull_request", "get_commit_checks", "get_forge_status", "list_ci_runs", "get_ci_run",
];
export const workflowModelPin = {
  scope: "builtin", revision: "93330359208e22c78e1da9435fea2d4000728dab9577e5b410c9815e779bf1b0",
} as const;
// Only a definitive provider failure may request another read. An exception
// from dispatch, authorization, persistence or transport has no such meaning.
export class WorkflowReadFailed extends Error {
  constructor(readonly failedAt: number) {
    super("Workflow read failed");
  }
}

export type WorkflowRetry = {
  maxAttempts: number;
  backoff: "static" | "linear" | "exponential";
  delayMs: number;
};

export type WorkflowData = Record<string, unknown>;
export type WorkflowAction =
  | { type: "script"; slug: string; pin?: WorkflowPin; inference?: "bounded"; answerJsonSchema?: WorkflowJsonSchema; args?: WorkflowData }
  | { type: "tool"; name: string; args?: WorkflowData }
  | { type: "decision"; args: WorkflowData; path: string; ports: string[] }
  | ({ type: "agent_turn"; waitForCompletion?: boolean; costUsd: number; answerSchema?: WorkflowTypes; answerJsonSchema?: WorkflowJsonSchema;
      setupBindings?: { template?: string; selector?: string } } & (
      | { template: string; vars?: WorkflowData; prompt?: never }
      | { prompt: string; template?: never; vars?: never }
    ) & (
      | { selection: FactorySelection; target?: never; backend?: never; model?: never; role?: never; reasoningEffort?: never; selector?: never; serviceTier?: never }
      | { selection?: never; target: { agent: string }; selector?: never; serviceTier?: never; backend?: never; model?: never; reasoningEffort?: never; role?: never }
      | { selection?: never; target?: never; backend: AppServerBackendKind; model: string; reasoningEffort: string; role: string; selector?: string; serviceTier?: string }
    ));

export type WorkflowNode = { id: string; alias?: string; timeoutMs: number; retry?: WorkflowRetry } & (
  | WorkflowAction
  | { type: "validate"; path: string; schema: WorkflowJsonSchema }
  | { type: "match"; path: string; op: "eq" | "ne" | "gt" | "lt" | "gte" | "lte"; value: string | boolean | number | null }
  | { type: "foreach"; items: string; concurrency: number; failure: "collect" | "fail"; action: WorkflowAction }
  | { type: "wait"; when: "ci_passed" | "ci_failed" | "pr_merged" | "turn_completed" | "timer" | "event";
      event?: string; filter?: WorkflowData;
      delayMs?: number; turnId?: string; prUrl?: string; headSha?: string; baseRefName?: string; workspaceHead?: boolean }
  | { type: "approval"; message: string; authority?: "factory" }
  | { type: "sub_workflow"; slug: string; version: number; args?: WorkflowData }
);

type WorkflowTypes = Record<string, "string" | "number" | "boolean" | "array" | "object">;
export type WorkflowGraph = {
  id: string;
  slug: string;
  version: number;
  setup?: WorkflowSchema;
  inputs: WorkflowTypes;
  nodes: WorkflowNode[];
  edges: { from: string; port: string; to?: string; exit?: string }[];
  limits: { maxIterations: number; maxStepsPerRun: number; maxCostUsd?: number };
};

// Validate again when preparing a stored graph. Older versions may have
// admitted a tool that now needs a dedicated, metered action.
export function checkWorkflowTool(name: string) {
  workflowCheck(!/^(workflow_|script_run$|script_action_call$|decisions_invoke$|assigned_agent_dispatch$|handoff_task$)/.test(name), "recursive or metered tool");
}

export function workflowCheck(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error("Invalid workflow " + reason);
}

export function workflowObject(value: unknown, keys?: string[]): WorkflowData {
  workflowCheck(value && typeof value === "object" && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value))
    && (!keys || Object.keys(value).every((key) => keys.includes(key))), "object or unknown fields");
  return value as WorkflowData;
}

export function workflowKey(value: unknown): string {
  workflowCheck(typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(value)
    && value !== "constructor" && value !== "prototype", "identifier");
  return value;
}

export function workflowNumber(value: unknown, max = 1_000_000): number {
  workflowCheck(typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= max, "integer limit");
  return value;
}

function cost(value: unknown) {
  workflowCheck(typeof value === "number" && value >= 0 && value <= 100_000 && Number.isFinite(value), "cost");
}

function label(value: unknown) {
  workflowCheck(typeof value === "string" && value.trim() && value.length <= 512, "text");
}

function path(value: unknown) {
  workflowCheck(typeof value === "string" && value.length <= 256, "path");
  for (const key of value.split(".")) workflowKey(key);
}

function ports(raw: unknown, actionOnly = false): string[] {
  const n = workflowObject(raw);
  const fields = (...names: string[]) => workflowObject(n, [...(actionOnly ? [] : ["id", "timeoutMs", "alias", "retry"]),
    "type", ...(n.type === "agent_turn" ? ["answerSchema", "answerJsonSchema", "setupBindings"] : []), ...names]);
  if (!actionOnly) {
    workflowKey(n.id);
    workflowNumber(n.timeoutMs, 604_800_000);
    if (n.retry !== undefined) {
      workflowCheck(n.type === "tool" && workflowRetryTools.includes(n.name as string), "retry requires a read-only tool");
      const r = workflowObject(n.retry, ["maxAttempts", "backoff", "delayMs"]);
      workflowCheck(workflowNumber(r.maxAttempts, 10) >= 2, "attempt limit");
      workflowNumber(r.delayMs, 3_600_000);
      workflowCheck(["static", "linear", "exponential"].includes(r.backoff as string), "backoff");
    }
  }
  if (n.args !== undefined) workflowObject(n.args);
  switch (n.type) {
    case "script":
      fields("slug", "args", "pin", "inference", "answerJsonSchema");
      if (n.answerJsonSchema !== undefined) {
        workflowCheck(n.inference === "bounded", "answer requires bounded inference");
        assertWorkflowSchema(n.answerJsonSchema);
      }
      if (n.pin !== undefined) {
        const pin = workflowObject(n.pin, ["revision", "sourceHash", "version", "scope"]);
        if (pin.version !== undefined) workflowNumber(pin.version);
        workflowCheck(pin.scope === undefined || (typeof pin.scope === "string"
          && ["agent", "profile", "builtin", "repository"].includes(pin.scope)), "script scope");
        for (const hash of pin.sourceHash === undefined ? [pin.revision] : [pin.revision, pin.sourceHash]) {
          workflowCheck(typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash), "script revision");
        }
      }
      if (n.inference !== undefined) workflowCheck(n.inference === "bounded" && n.pin, "pinned inference script");
      workflowKey(n.slug);
      break;
    case "tool":
      fields("name", "args");
      workflowKey(n.name);
      checkWorkflowTool(String(n.name));
      break;
    case "decision": {
      fields("args", "path", "ports");
      const request = workflowObject(n.args, ["decisionId", "name", "version", "input", "inputs", "definition"]);
      workflowCheck((request.input !== undefined) !== (request.inputs !== undefined)
        && [request.decisionId, request.name, request.definition].filter(v => v !== undefined).length === 1
        && (typeof request.decisionId === "string" || typeof request.name === "string"
          || (request.definition !== undefined && request.version === undefined && workflowObject(request.definition))), "decision request");
      path(n.path);
      workflowCheck(Array.isArray(n.ports) && n.ports.length && n.ports.length <= 64
        && new Set(n.ports).size === n.ports.length, "decision ports");
      return n.ports.map(workflowKey);
    }
    case "agent_turn":
      workflowCheck(n.waitForCompletion === undefined || typeof n.waitForCompletion === "boolean", "task wait mode");
      if (n.prompt !== undefined) {
        workflowCheck(typeof n.prompt === "string" && n.prompt.trim() && n.prompt.length <= 65536
          && n.template === undefined && n.vars === undefined, "literal prompt");
      } else workflowCheck(typeof n.template === "string" && (isSavedPromptName(n.template) || factoryPrompt(n.template)),
        "prompt template name");
      if (n.selection !== undefined) {
        fields("waitForCompletion", "prompt", "template", "vars", "costUsd", "selection");
        parseFactorySelection(n.selection, n);
      } else if (n.target !== undefined) {
        fields("waitForCompletion", "prompt", "template", "target", "vars", "costUsd");
        workflowKey(workflowObject(n.target, ["agent"]).agent);
      } else {
        fields("waitForCompletion", "prompt", "template", "backend", "model", "role", "reasoningEffort", "vars", "costUsd", "selector", "serviceTier");
        // Immutable pre-selector graphs use a display label for the role.
        // Keep those labels readable even when they aren't routing tokens.
        if (n.selector !== undefined) {
          parseTurnRouteContext({ backend: n.backend, role: n.role, selector: n.selector });
        }
        if (n.serviceTier !== undefined) label(n.serviceTier);
        workflowCheck(typeof n.backend === "string" && isAppServerBackendKind(n.backend), "backend");
        for (const field of [n.model, n.reasoningEffort, n.role]) label(field);
      }
      if (n.answerJsonSchema !== undefined) {
        workflowCheck(n.waitForCompletion !== false && n.answerSchema === undefined, "expected one completed answer schema");
        assertWorkflowSchema(n.answerJsonSchema);
      }
      if (n.answerSchema !== undefined) {
        workflowCheck(n.waitForCompletion !== false, "answer requires completion");
        const schema = workflowObject(n.answerSchema);
        workflowCheck(Object.keys(schema).length > 0 && Object.keys(schema).length <= 64, "answer fields");
        for (const [key, type] of Object.entries(schema)) {
          workflowKey(key);
          checkWorkflowType(type);
        }
      }
      if (n.vars !== undefined) workflowObject(n.vars);
      cost(n.costUsd);
      workflowCheck(Number(n.costUsd) > 0, "turn reservation");
      break;
    default:
      workflowCheck(!actionOnly, "foreach action");
      switch (n.type) {
        case "validate":
          fields("path", "schema");
          path(n.path);
          assertWorkflowSchema(n.schema);
          break;
        case "match":
          fields("path", "op", "value");
          path(n.path);
          workflowCheck(["eq", "ne", "gt", "gte", "lt", "lte"].includes(n.op as string)
            && (typeof n.value === "number" || ((n.op === "eq" || n.op === "ne")
              && (n.value === null || typeof n.value === "boolean" || typeof n.value === "string"))), "predicate");
          return ["true", "false"];
        case "foreach":
          fields("items", "concurrency", "failure", "action");
          path(n.items);
          workflowNumber(n.concurrency, 16);
          workflowCheck(n.failure === "collect" || n.failure === "fail", "join policy");
          ports(n.action, true);
          return n.failure === "collect" ? ["ok", "partial"] : ["ok"];
        case "wait":
          if (n.when === "event") {
            fields("when", "event", "filter");
            const event = workflowEventCatalog.find(e => e.name === n.event);
            workflowCheck(event, "event name");
            if (n.filter !== undefined) {
              const filter = workflowObject(n.filter);
              workflowCheck(Object.keys(filter).length <= 32, "filter size");
              for (const [key, value] of Object.entries(filter)) {
                const [root, nested] = key.split(".");
                const field = Object.hasOwn(event.fields, root) && event.fields[root];
                workflowCheck(validWorkflowEventPath(key) && (n.event === "webhook"
                  || (nested ? field === "object" || field === "array" : value !== null && field === typeof value)), "filter path or type");
                workflowCheck(value === null || typeof value === "boolean" || Number.isFinite(value)
                  || (typeof value === "string" && value.length <= 1024), "filter value");
              }
            }
          } else if (n.when === "timer") {
            fields("when", "delayMs");
            workflowNumber(n.delayMs, Number(n.timeoutMs) - 1);
          } else if (n.when === "turn_completed") {
            fields("when", "turnId");
            label(n.turnId);
          } else {
            fields("when", "prUrl", "headSha", "baseRefName", "workspaceHead");
            workflowCheck(n.workspaceHead === undefined || (n.when === "ci_passed"
              && typeof n.workspaceHead === "boolean"), "workspace head");
            workflowCheck(["pr_merged", "ci_passed", "ci_failed"].includes(n.when as string), "event");
            if (n.prUrl !== undefined) label(n.prUrl);
            if (n.headSha !== undefined) label(n.headSha);
            if (n.baseRefName !== undefined) {
              workflowCheck(n.workspaceHead === true, "base requires workspace head");
              label(n.baseRefName);
            }
          }
          break;
        case "approval":
          fields("message", "authority");
          workflowCheck(n.authority === undefined || n.authority === "factory", "approval authority");
          label(n.message);
          return ["approved", "rejected"];
        case "sub_workflow":
          fields("slug", "version", "args");
          workflowKey(n.slug);
          workflowNumber(n.version);
          break;
        default: throw new Error("Unknown workflow node");
      }
  }
  return ["ok"];
}

function checkWorkflowType(type: unknown) {
  workflowCheck(["string", "number", "boolean", "object", "array"].includes(type as string), "input type");
}

// A colon is outside the existing reference grammar. Literal argument
// objects (including JSON Schema documents) never opt into binding.
export function workflowReference(value: string) {
  const separator = value.indexOf(":");
  if (separator < 0) return { path: value.slice(1) };
  const type = value.slice(separator + 1);
  checkWorkflowType(type);
  return { path: value.slice(1, separator), type };
}

export function workflowTypedValue(value: unknown, type: unknown) {
  workflowCheck(value != null && (Array.isArray(value) ? "array" : typeof value) === type
    && (type !== "number" || Number.isFinite(value)), "data type");
  return value;
}

// The host owns the envelope. Never accept an answer's taskId as admission evidence.
export function workflowAnswer(value: unknown, schema: WorkflowTypes) {
  const envelope = workflowObject(value);
  workflowCheck(typeof envelope.text === "string" && envelope.text.length <= 131072, "answer text");
  const answer = workflowObject(JSON.parse(envelope.text), Object.keys(schema));
  checkJson(answer);
  for (const [key, type] of Object.entries(schema)) {
    workflowCheck(Object.hasOwn(answer, key), "missing answer field");
    workflowTypedValue(answer[key], type);
  }
  return { ...envelope, answer };
}

export function workflowJsonAnswer(value: unknown, schema: WorkflowJsonSchema) {
  const envelope = workflowObject(value);
  workflowCheck(typeof envelope.text === "string" && envelope.text.length <= 131072, "answer text");
  const answer: unknown = JSON.parse(envelope.text);
  checkJson(answer);
  validateWorkflowValue(answer, schema);
  return { ...envelope, answer };
}

export function workflowWaitsForEvent(graph: WorkflowGraph) {
  return graph.nodes.some(node => node.type === "wait" && node.when === "event");
}

function checkJson(value: unknown, depth = 0) {
  workflowCheck(depth <= 24, "nesting");
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    for (const item of value) checkJson(item, depth + 1);
    return;
  }
  for (const item of Object.values(workflowObject(value))) checkJson(item, depth + 1);
}

// The first node is the only entry. Every output port has exactly one destination.
export function validateWorkflowGraph(value: unknown, tasksAvailable = true): WorkflowGraph {
  const g = workflowObject(value, ["id", "slug", "version", "inputs", "setup", "nodes", "edges", "limits"]);
  checkJson(value);
  workflowCheck(JSON.stringify(value).length <= 131072, "size");
  workflowKey(g.id);
  workflowKey(g.slug);
  workflowNumber(g.version);
  const schema = workflowObject(g.setup === undefined ? {} : g.setup) as WorkflowSchema;
  validateSetupSchema(schema, workflowKey);
  const limits = workflowObject(g.limits, ["maxIterations", "maxStepsPerRun", "maxCostUsd"]);
  workflowNumber(limits.maxIterations, 1000);
  workflowNumber(limits.maxStepsPerRun, 10_000);
  if (limits.maxCostUsd !== undefined) cost(limits.maxCostUsd);
  for (const [key, type] of Object.entries(workflowObject(g.inputs))) {
    workflowKey(key);
    checkWorkflowType(type);
  }
  workflowCheck(Array.isArray(g.nodes) && g.nodes.length && g.nodes.length <= 128
    && Array.isArray(g.edges) && g.edges.length <= 512, "graph size");
  const remaining = new Map<string, Set<string>>();
  const aliases = new Map<string, WorkflowNode>();
  const consumers = new Map<string, Set<string>>();
  const approvals = new Set<string>();
  for (const node of g.nodes) {
    const names = ports(node);
    if (node.alias !== undefined) {
      const alias = workflowKey(node.alias);
      workflowCheck(!aliases.has(alias), "duplicate alias");
      aliases.set(alias, node);
    }
    workflowCheck(!remaining.has(node.id), "duplicate node");
    remaining.set(node.id, new Set(names));
    if (node.type === "approval") approvals.add(node.id);
  }
  let consumer: string;
  function reference(raw: string, item: boolean, expected?: unknown) {
    path(raw);
    const [scope, key] = raw.split(".");
    if (scope === "aliases") {
      const producer = key && aliases.get(key);
      workflowCheck(producer, "missing alias " + key);
      workflowCheck(producer.id !== consumer, "self alias " + key);
      if (!consumers.has(producer.id)) consumers.set(producer.id, new Set());
      consumers.get(producer.id)!.add(consumer);
      const [, , result, field, nested] = raw.split(".");
      if (producer.type === "agent_turn" && result === "taskId") {
        workflowCheck(tasksAvailable, "task identity unavailable on this owner");
      }
      if (producer.type === "agent_turn" && producer.answerSchema && result === "answer" && field) {
        workflowCheck(Object.hasOwn(producer.answerSchema, field), "answer field " + field);
        if (!nested && expected) workflowCheck(producer.answerSchema[field] === expected, "answer type " + field);
      }
      return;
    }
    if (scope === "item") return workflowCheck(item, "item outside foreach");
    if (scope === "input") return workflowCheck(!key || Object.hasOwn(g.inputs as WorkflowData, key), "input reference");
    if (scope === "setup") return workflowCheck(key && Object.hasOwn(schema, key) && raw === "setup." + key, "setup reference");
    workflowCheck(scope === "nodes" && key && remaining.has(key), "node reference");
  }
  function bindings(value: unknown, item: boolean) {
    if (typeof value === "string" && value.startsWith("$")) {
      const ref = workflowReference(value);
      reference(ref.path, item, ref.type);
    } else if (value && typeof value === "object") {
      for (const part of Object.values(value)) bindings(part, item);
    }
  }
  for (const node of g.nodes as WorkflowNode[]) {
    consumer = node.id;
    if (node.type === "match" || node.type === "validate") reference(node.path, false);
    if (node.type === "foreach") reference(node.items, false);
    const action = node.type === "foreach" ? node.action : node;
    if (action.type === "agent_turn") {
      if (action.setupBindings !== undefined) {
        const fields = workflowObject(action.setupBindings, ["template", "selector"]);
        for (const [name, key] of Object.entries(fields)) {
          const setupField = schema[workflowKey(key)];
          workflowCheck(setupField?.format === (name === "template" ? "prompt" : "selector")
            && (setupField.required || setupField.default !== undefined), "setup field for " + name);
          if (name === "template") workflowCheck(action.template, "template binding");
          else workflowCheck(!action.target && action.selector, "selector binding");
        }
      }
      bindings(action.vars, node.type === "foreach");
    }
    else if ("args" in action) bindings(action.args, node.type === "foreach");
    else if (action.type === "wait" && action.when !== "event") bindings(action, false);
  }
  if (workflowWaitsForEvent(value as WorkflowGraph)) {
    for (const node of g.nodes as WorkflowNode[]) {
      workflowCheck(node.type === "match" || node.type === "validate"
        || (node.type === "wait" && (node.when === "event" || node.when === "timer"))
        || (node.type === "script" && node.pin && !node.inference && !node.slug.startsWith("dreaming-")
          && node.slug !== "workflow-preflight"), "event waits require capability-free steps");
    }
  }
  const entry = g.nodes[0].id;
  const next = new Map<string, string[]>();
  const previous = new Map<string, string[]>();
  const exits = new Set<string>();
  for (const edge of g.edges) {
    workflowObject(edge, ["from", "port", "to", "exit"]);
    workflowCheck(remaining.get(edge.from)?.delete(edge.port), "unknown or duplicate port");
    if (edge.to === undefined) {
      workflowKey(edge.exit);
      exits.add(edge.from);
    } else {
      workflowCheck(!approvals.has(edge.from) || edge.port === "approved", "rejected approval must exit");
      workflowCheck(edge.exit === undefined && remaining.has(edge.to) && edge.to !== entry, "edge target");
      if (!next.has(edge.from)) next.set(edge.from, []);
      if (!previous.has(edge.to)) previous.set(edge.to, []);
      next.get(edge.from)!.push(edge.to);
      previous.get(edge.to)!.push(edge.from);
    }
  }
  for (const names of remaining.values()) workflowCheck(!names.size, "unwired port");
  for (const [visited, links] of [[new Set<string>([entry]), next], [exits, previous]] as const) {
    for (const id of visited) for (const target of links.get(id) ?? []) visited.add(target);
    workflowCheck(visited.size === remaining.size, "unreachable node or exit");
  }
  // Every path to a consumer must pass its source. One bounded walk per
  // distinct source, independent of field count and number of iterations.
  for (const [source, targets] of consumers) {
    if (source === entry) continue;
    const seen = new Set<string>([entry]);
    for (const id of seen) {
      workflowCheck(!targets.has(id), "alias unavailable at " + id);
      for (const dest of next.get(id) ?? []) if (dest !== source) seen.add(dest);
    }
  }
  return value as WorkflowGraph;
}

// An edit replaces whole outgoing edge sets, never positional array entries.
// Validate once at the end so an insertion and its reroute are indivisible.
export function patchWorkflowGraph(graph: WorkflowGraph, args: WorkflowData, tasksAvailable = true): WorkflowGraph {
  workflowCheck((args.node === undefined) !== (args.changes === undefined), "supply node or changes");
  const changes = args.node === undefined ? args.changes : [{ id: workflowObject(args.node).id, node: args.node }];
  workflowCheck(Array.isArray(changes) && changes.length > 0 && changes.length <= 256, "changes");
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const outgoing = new Map<string, WorkflowGraph["edges"]>();
  for (const edge of graph.edges) {
    if (!outgoing.has(edge.from)) outgoing.set(edge.from, []);
    outgoing.get(edge.from)!.push(edge);
  }
  const edited = new Set<string>();
  for (const raw of changes) {
    const change = workflowObject(raw, ["id", "node", "insert", "remove", "edges"]);
    const id = workflowKey(change.id);
    workflowCheck(!edited.has(id) && nodes.has(id) === (change.insert === undefined), "patch target");
    edited.add(id);
    if (change.remove !== undefined) {
      workflowCheck(change.remove === true && Object.keys(change).length === 2, "remove");
      nodes.delete(id);
      outgoing.delete(id);
      continue;
    }
    workflowCheck(change.node === undefined || change.insert === undefined, "replacement");
    if (change.node !== undefined || change.insert !== undefined) {
      const node = workflowObject(change.node === undefined ? change.insert : change.node);
      workflowCheck(node.id === id, "node identity");
      nodes.set(id, node as WorkflowNode);
    } else workflowCheck(change.edges !== undefined, "empty change");
    if (change.edges !== undefined) {
      workflowCheck(Array.isArray(change.edges), "edges");
      outgoing.set(id, change.edges.map(edge => ({
        from: id, ...workflowObject(edge, ["port", "to", "exit"]),
      })) as WorkflowGraph["edges"]);
    }
  }
  return validateWorkflowGraph({ ...graph, version: graph.version + 1,
    nodes: [...nodes.values()], edges: [...outgoing.values()].flat() }, tasksAvailable);
}
