import {
  validWorkflowEventPath, workflowEventCatalog, workflowEventValue, workflowEventWhere,
  type WorkflowCatalogRule, type WorkflowEventSample,
} from "@pwragent/shared/workflow-event-catalog";
import { workflowCheck, workflowObject, workflowTypedValue, type WorkflowData, type WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowEventRule } from "@pwragent/shared/workflow-setup";
import { isSecretFieldName } from "@pwragent/shared/secret-field-names";
import { redactSecretStringValue } from "../util/redact-mcp-tool-args";

const sensitive = /cookie|signature|signing[-_]?key|authorization|credential|password|secret|token|api[-_]?key/i;

function definition(name: unknown) {
  const found = workflowEventCatalog.find(item => item.name === name);
  workflowCheck(found, "catalog event");
  return found;
}

function fields(raw: unknown) {
  const entries = Object.entries(workflowObject(raw === undefined ? {} : raw));
  workflowCheck(entries.length <= 32, "event field count");
  return entries;
}

function text(value: unknown): value is string {
  return typeof value === "string" && value.length <= 256 && !!value.trim() && !/[\0\r\n]/.test(value);
}

// Header filters refer only to sender metadata inside the signed envelope.
// Never make transport credentials or arbitrary request headers graph inputs.
function headers(raw: unknown) {
  const result: Record<string, string> = Object.create(null);
  for (const [key, value] of fields(raw)) {
    const name = key.toLowerCase();
    workflowCheck(/^[a-z][a-z0-9-]{0,63}$/.test(name) && !sensitive.test(name)
      && !Object.hasOwn(result, name) && text(value), "event header");
    result[name] = value;
  }
  return result;
}

function checkFilter(raw: unknown) {
  const filter = workflowObject(raw, ["body", "headers"]);
  const metadata = fields(filter.headers);
  const body = fields(filter.body);
  workflowCheck(metadata.length || body.length, "empty delivery filter");
  const names = new Set<string>();
  for (const [key, expected] of metadata) {
    const values = Array.isArray(expected) ? expected : [expected];
    workflowCheck(values.length > 0 && values.length <= 32 && values.every(text)
      && !names.has(key.toLowerCase()), "header alternatives");
    headers({ [key]: values[0] });
    names.add(key.toLowerCase());
  }
  for (const [path, expected] of body) {
    const values = Array.isArray(expected) ? expected : [expected];
    workflowCheck(validWorkflowEventPath(path) && values.length > 0 && values.length <= 32
      && values.every(value => value === null || typeof value === "boolean" || Number.isFinite(value)
        || typeof value === "string" && value.length <= 512), "body alternatives");
  }
}

function accepts(actual: unknown, expected: unknown) {
  return Array.isArray(expected) ? expected.includes(actual) : expected === actual;
}

function bounded(value: unknown, depth = 0) {
  workflowCheck(depth <= 12, "event depth");
  if (typeof value === "string") {
    workflowCheck(value.length <= 32768 && !value.includes("\0") && redactSecretStringValue(value) === value
      && !/(?:whsec_|sk-[A-Za-z0-9_-]{18,}|github_pat_|gh[pousr]_[a-zA-Z0-9]{16,}|AKIA[A-Z0-9]{16}|xox[baprs]-)/.test(value),
    "sensitive event value");
  } else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      workflowCheck(!["__proto__", "prototype", "constructor"].includes(key)
        && !isSecretFieldName(key) && !sensitive.test(key), "sensitive event field");
      bounded(child, depth + 1);
    }
  } else {
    workflowCheck(value === null || typeof value === "boolean" || Number.isFinite(value), "event value");
  }
}

function elementType(key: string) {
  return key === "pull_requests" ? "number" : "string";
}

const types = ["string", "boolean", "number", "array", "object"];

export function checkCatalogRule(rule: WorkflowData, graph: WorkflowGraph) {
  workflowObject(rule, ["kind", "eventName", "enabled", "input", "cooldownMs", "mapping", "match", "schema", "headers", "filter"]);
  const { name, fields: catalog } = definition(rule.eventName);
  const custom = name === "webhook";
  const row = name.startsWith("app.row.");
  const allowed = ["where"];
  if (catalog.repo) allowed.push("repo");
  if (catalog.project) allowed.push("project");
  if (catalog.status && name !== "swarm:task.updated") allowed.push("status");
  if (catalog.labels || catalog.label) allowed.push("label");
  if (catalog.assignees || catalog.assignee || catalog.assigned_to) allowed.push("assignee");
  if (row) allowed.push("appId", "model");
  if (row || name === "swarm:task.updated") allowed.push("changed");
  const match = workflowObject(rule.match === undefined ? {} : rule.match, allowed);
  workflowCheck(!row || text(match.appId), "row appId");
  for (const [key, value] of Object.entries(match)) {
    if (key === "where") {
      for (const [path] of fields(value)) workflowCheck(validWorkflowEventPath(path), "event filter path");
    } else if (key === "changed") {
      workflowCheck(Array.isArray(value) && value.length && value.length <= 32 && value.every(text), "changed fields");
    } else {
      workflowCheck(text(value), "event match");
    }
  }
  headers(rule.headers);
  if (rule.filter !== undefined) checkFilter(rule.filter);
  workflowCheck(custom || rule.schema === undefined, "schema only applies to webhooks");
  const schema = Object.fromEntries(fields(rule.schema));
  for (const [path, type] of Object.entries(schema)) {
    workflowCheck(validWorkflowEventPath(path) && typeof type === "string" && types.includes(type), "event schema");
  }
  const input = workflowObject(rule.input, Object.keys(graph.inputs));
  const mapping = workflowObject(rule.mapping === undefined ? {} : rule.mapping, Object.keys(graph.inputs));
  for (const [key, type] of Object.entries(graph.inputs)) {
    if (!Object.hasOwn(mapping, key)) {
      workflowTypedValue(input[key], type);
      continue;
    }
    const path = mapping[key];
    workflowCheck(!Object.hasOwn(input, key) && typeof path === "string" && validWorkflowEventPath(path), "event mapping");
    const [root, index, child] = path.split(".");
    const field = catalog[root!];
    let compatible = field === type;
    if (custom) {
      compatible = !Object.hasOwn(schema, path) || schema[path] === type;
    } else if (index !== undefined) {
      // Only row and task objects have dynamic contents. Catalog arrays
      // are homogeneous and their indexed elements are always scalar.
      compatible = field === "object" || (field === "array" && child === undefined
        && /^(0|[1-9]\d{0,4})$/.test(index) && Number(index) < 65536 && type === elementType(root!));
    }
    workflowCheck(compatible, "event mapping type for " + key);
  }
  bounded(rule);
}

function normalize(name: string, data: WorkflowData) {
  if (name.startsWith("app.row.") || name === "swarm:task.updated") {
    const task = name === "swarm:task.updated";
    const key = task ? "taskId" : "id";
    const rowId = data.rowId ?? data[key];
    const op = name.split(".").at(-1);
    workflowCheck((data.op === undefined || data.op === op) && (data[key] === undefined || data[key] === rowId),
      "row identity");
    const payload: WorkflowData = { ...data, rowId, op, [key]: rowId };
    if (task) {
      payload.status ??= payload.after && workflowObject(payload.after).status;
      workflowCheck(!payload.after || workflowObject(payload.after).status === payload.status, "task status");
      workflowCheck(payload.model === undefined || payload.model === "swarm:task", "task model");
      payload.model = "swarm:task";
    }
    return Object.fromEntries(Object.entries(payload).filter(([k, v]) => v !== null || (k !== "before" && k !== "after")));
  }
  return data;
}

export function eventSample(raw: unknown): WorkflowEventSample {
  const sample = workflowObject(raw, ["eventName", "payload", "headers"]);
  const { name, fields, required } = definition(sample.eventName);
  const payload = normalize(name, workflowObject(sample.payload, name === "webhook" ? undefined : Object.keys(fields)));
  bounded(sample);
  workflowCheck(Buffer.byteLength(JSON.stringify(sample)) <= 65536, "event size");
  for (const key of required) workflowCheck(Object.hasOwn(payload, key), "missing event field " + key);
  if (name !== "webhook") {
    for (const [key, value] of Object.entries(payload)) {
      workflowTypedValue(value, fields[key]);
      if (Array.isArray(value)) {
        workflowCheck(value.every(item => elementType(key) === "number" ? Number.isSafeInteger(item) : text(item)), "event array");
      }
      if (required.includes(key) && typeof value === "string" && key !== "text" && key !== "comment") {
        workflowCheck(!!value.trim(), "empty event field");
      }
    }
    if (name.startsWith("github.") || payload.action !== undefined) {
      workflowCheck(payload.action === name.split(".").at(-1), "event action");
    }
  }
  return { eventName: name, payload, headers: headers(sample.headers) };
}

function candidates(payload: WorkflowData, key: string) {
  if (key === "label") return Object.hasOwn(payload, "label") ? [payload.label] : payload.labels;
  if (key === "assignee") return Object.hasOwn(payload, "assigned_to")
    ? [payload.assigned_to, payload.assigned_to_account_id]
    : [payload.assignee, payload.assignee_account_id, payload.assignees].flat();
  return [payload[key]];
}

export function catalogMatches(rule: WorkflowCatalogRule, event: WorkflowEventSample) {
  const { payload } = event;
  if (event.eventName !== rule.eventName) return false;
  for (const [key, value] of Object.entries(rule.headers ?? {})) {
    if (event.headers?.[key.toLowerCase()] !== value) return false;
  }
  for (const [key, expected] of Object.entries(rule.filter?.headers ?? {})) {
    if (!accepts(event.headers?.[key.toLowerCase()], expected)) return false;
  }
  for (const [path, expected] of Object.entries(rule.filter?.body ?? {})) {
    if (!accepts(workflowEventValue(payload, path), expected)) return false;
  }
  for (const [key, type] of Object.entries(rule.schema ?? {})) {
    const value = workflowEventValue(payload, key);
    if (value == null || (Array.isArray(value) ? "array" : typeof value) !== type) return false;
  }
  const match = rule.match;
  for (const [key, value] of Object.entries(match ?? {})) {
    if (key === "where") {
      if (!workflowEventWhere(payload, match!.where!)) return false;
    } else if (key === "appId" || key === "model") {
      if (payload[key] !== value) return false;
    } else if (key === "changed") {
      const changed = new Set(payload.changed as string[] | undefined);
      if (!match!.changed!.some(column => changed.has(column))) return false;
    } else {
      const actual = candidates(payload, key);
      if (!Array.isArray(actual) || typeof value !== "string"
        || !actual.some(item => typeof item === "string" && item.trim().toLowerCase() === value.trim().toLowerCase())) return false;
    }
  }
  return true;
}

export function mappedInput(graph: WorkflowGraph, rule: WorkflowCatalogRule, event: WorkflowEventSample) {
  const input = { ...rule.input };
  for (const [key, path] of Object.entries(rule.mapping ?? {})) {
    input[key] = workflowTypedValue(workflowEventValue(event.payload, path), graph.inputs[key]);
  }
  workflowCheck(Buffer.byteLength(JSON.stringify(input)) <= 131072, "mapped event size");
  return input;
}

export function testEvent(graph: WorkflowGraph, rules: WorkflowEventRule[], sample: unknown) {
  const event = eventSample(sample);
  for (const [index, rule] of rules.entries()) {
    if (rule.kind === "event" && rule.enabled && catalogMatches(rule, event)) {
      return { matched: true, index, inputs: Object.keys(mappedInput(graph, rule, event)) };
    }
  }
  return { matched: false };
}
