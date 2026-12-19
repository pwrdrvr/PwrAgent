import {
  validWorkflowEventPath, workflowEventCatalog, workflowEventValue, type WorkflowCatalogRule,
  type WorkflowEventFields, type WorkflowEventSample,
} from "@pwragent/shared/workflow-event-catalog";
import type { WorkflowGraph } from "@pwragent/shared/workflow-graph";
import type { WorkflowEventRule, WorkflowValues } from "@pwragent/shared/workflow-setup";
import { isSecretFieldName } from "@pwragent/shared/secret-field-names";
import { checkWorkflowNumbers } from "./workflow-draft";

export const catalog = new Map(workflowEventCatalog.map(event => [event.name, event]));
export const eventTypes = ["string", "number", "boolean", "object", "array"] as const;
export const messageInputs = new Set(["platform", "connectionId", "conversationId", "actorId", "text", "id"]);

function record(value: unknown): value is WorkflowValues {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function safeDraft(value: unknown, signed: boolean, depth = 0): boolean {
  if (depth > 24) return false;
  if (typeof value === "string") return !/whsec_|^Bearer\s|github_pat_|gh[pousr]_[a-zA-Z0-9]{16,}|sk-[A-Za-z0-9_-]{18,}|xox[baprs]-|AKIA[A-Z0-9]{16}/i.test(value);
  if (!value || typeof value !== "object") return true;
  return Object.entries(value).every(([key, item]) => !isSecretFieldName(key)
    && (!signed || !/cookie|signature|signing[-_]?key|authorization|credential|password|secret|token|api[-_]?key|^auth$|^webhook-(?:id|timestamp)$/i.test(key))
    && !["__proto__", "prototype", "constructor"].includes(key) && safeDraft(item, signed, depth + 1));
}

function safeRule(row: unknown) {
  return record(row) && safeDraft(row, row.kind === "event");
}

export function allowsIncomingEvents(graph: WorkflowGraph, scriptPins: boolean) {
  return graph.nodes.every(node => node.type === "match" || (node.type === "script" && !!node.pin && !node.inference
    && scriptPins && !node.slug.startsWith("dreaming-") && node.slug !== "workflow-preflight"));
}

// Advanced edits can be incomplete. Keep the last renderable rows until the
// entire document is safe to hand to typed controls. The owner validates policy.
export function parseEventRules(text: string): WorkflowEventRule[] | undefined {
  try {
    if (text.length > 262144) return;
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed) || parsed.length > 16 || !parsed.every(safeRule)) return;
    for (const row of parsed) {
      if (!record(row) || !record(row.input) || typeof row.enabled !== "boolean"
        || (row.cooldownMs !== undefined && typeof row.cooldownMs !== "number")) return;
      if (row.kind === "turn_completed" || row.kind === "inbound_message") continue;
      if (row.kind !== "event" || typeof row.eventName !== "string" || !catalog.has(row.eventName)) return;
      for (const pair of [row.headers, row.schema, row.mapping]) {
        if (pair !== undefined && (!record(pair) || Object.values(pair).some(v => typeof v !== "string"))) return;
      }
      if (row.filter !== undefined) {
        if (!record(row.filter)) return;
        for (const [key, values] of Object.entries(row.filter)) {
          if (!record(values) || !["headers", "body"].includes(key)) return;
          for (const item of Object.values(values)) {
            const choices = Array.isArray(item) ? item : [item];
            if (choices.some(v => key === "headers" ? typeof v !== "string" : v !== null && typeof v === "object")) return;
          }
        }
      }
      const match = row.match;
      if (match !== undefined && (!record(match)
        || (match.where !== undefined && !record(match.where))
        || (match.changed !== undefined && (!Array.isArray(match.changed) || match.changed.some(v => typeof v !== "string")))
        || Object.entries(match).some(([k, v]) => k !== "where" && k !== "changed" && typeof v !== "string"))) return;
    }
    return parsed;
  } catch {
    return;
  }
}

export function checkEventDraft(rows: WorkflowEventRule[], sample?: WorkflowEventSample, inputs?: WorkflowEventFields) {
  if (!rows.every(safeRule) || !safeDraft(sample, true)) throw new Error("Remove credentials or deeply nested values before continuing.");
  checkWorkflowNumbers(rows);
  checkWorkflowNumbers(sample);
  for (const [index, row] of rows.entries()) {
    const label = "Rule " + (index + 1) + " · ";
    for (const [key, type] of Object.entries(inputs ?? {})) {
      if (row.kind === "inbound_message" && messageInputs.has(key)) continue;
      if (row.kind === "event" && row.mapping && Object.hasOwn(row.mapping, key)) {
        const path = row.mapping[key]!;
        const fields = row.eventName === "webhook" ? row.schema : catalog.get(row.eventName)?.fields;
        const root = fields?.[path.split(".")[0]!];
        const nested = path.includes(".") && (root === "object" || root === "array");
        if (!path || Object.hasOwn(row.input, key)
          || (row.eventName === "webhook" ? fields?.[path] && fields[path] !== type : !nested && fields?.[path] !== type)) {
          throw new Error(label + "Choose a " + type + " path for " + key + ".");
        }
      } else {
        const value = row.input[key];
        if (value == null || (Array.isArray(value) ? "array" : typeof value) !== type) {
          throw new Error(label + "Supply a " + type + " value for " + key + ".");
        }
      }
    }
    if (row.kind !== "event") continue;
    const paths = [...Object.keys(row.schema ?? {}), ...Object.keys(row.match?.where ?? {}),
      ...Object.keys(row.filter?.body ?? {}), ...Object.values(row.mapping ?? {})];
    if (!paths.every(validWorkflowEventPath)) throw new Error(label + "Use dot-separated payload paths without secret fields.");
    if (row.eventName.startsWith("app.row.") && !row.match?.appId?.trim()) throw new Error(label + "Enter the app ID.");
    const names = new Set<string>();
    for (const [key, value] of Object.entries(row.headers ?? {})) {
      if (!/^[a-z][a-z0-9-]{0,63}$/i.test(key) || names.has(key.toLowerCase()) || !value.trim() || value.length > 256) {
        throw new Error(label + "Use unique header names and values of 1–256 characters.");
      }
      names.add(key.toLowerCase());
    }
  }
}

function example(type: WorkflowEventFields[string], name: string) {
  switch (type) {
    case "boolean": return true;
    case "array": return [];
    case "object": return {};
    case "number": return 1;
    case "string": return name === "repo" ? "team/project" : "example";
  }
}

// Only build paths on our own fresh example. No shared prefix may point into
// the saved rule (including object-valued equality predicates).
export function eventExample(rule: WorkflowCatalogRule, inputs: WorkflowEventFields): WorkflowEventSample {
  const { eventName, match } = rule;
  const fields = eventName === "webhook" ? rule.schema : catalog.get(eventName)?.fields;
  const payload: WorkflowValues = {};
  function assign(path: string, value: unknown) {
    if (!validWorkflowEventPath(path)) return;
    const keys = path.split(".");
    let cursor: unknown = payload;
    for (const [i, key] of keys.entries()) {
      const next = keys[i + 1];
      const child = next === undefined ? value : {};
      if (Array.isArray(cursor)) {
        // Never turn a dotted path into a sparse or unbounded array allocation.
        const index = Number(key);
        if (!Number.isInteger(index) || index < 0 || index > 1023 || String(index) !== key) return;
        while (cursor.length < index) cursor.push(keys[0] === "pull_requests" ? 1 : "example");
        if (next === undefined || !Object.hasOwn(cursor, key)) cursor[index] = child;
        cursor = cursor[index];
      } else if (record(cursor)) {
        if (next === undefined || !Object.hasOwn(cursor, key)) cursor[key] = child;
        cursor = cursor[key];
      } else return;
    }
  }
  // Declare containers before their children, irrespective of schema insertion order.
  const levels: [string, WorkflowEventFields[string]][][] = [];
  for (const entry of Object.entries(fields ?? {})) {
    if (!validWorkflowEventPath(entry[0])) continue;
    const depth = entry[0].split(".").length;
    (levels[depth] ??= []).push(entry);
  }
  for (const level of levels) {
    for (const [path, type] of level ?? []) assign(path, example(type, path));
  }
  const operation = eventName.split(".").at(-1);
  if (eventName !== "webhook" && fields?.action) payload.action = operation;
  for (const [key, value] of Object.entries(match ?? {})) {
    if (key === "where" || value === undefined) continue;
    if (key === "label" && !fields?.label && fields?.labels) assign("labels", [value]);
    else if (key === "assignee" && fields?.assigned_to) assign("assigned_to", value);
    else if (key === "assignee" && !fields?.assignee && fields?.assignees) assign("assignees", [value]);
    else if (fields?.[key]) assign(key, structuredClone(value));
  }
  for (const [path, values] of Object.entries(rule.filter?.body ?? {})) {
    assign(path, Array.isArray(values) ? values[0] : values);
  }
  for (const [path, value] of Object.entries(match?.where ?? {})) assign(path, structuredClone(value));
  for (const [name, path] of Object.entries(rule.mapping ?? {})) {
    if (inputs[name] && workflowEventValue(payload, path) === undefined) assign(path, example(inputs[name], name));
  }
  if (eventName.startsWith("app.row.") || eventName === "swarm:task.updated") {
    const task = eventName === "swarm:task.updated";
    const id = task ? "taskId" : "id";
    const specified = (key: string) => Object.hasOwn(match?.where ?? {}, key) || Object.hasOwn(rule.filter?.body ?? {}, key);
    payload.op = operation;
    if (specified("rowId")) payload[id] = payload.rowId;
    else payload.rowId = payload[id];
    if (task) {
      payload.model = "swarm:task";
      if (record(payload.after)) {
        if (typeof payload.after.status === "string") payload.status = payload.after.status;
        else payload.after.status = payload.status;
      }
    }
  }
  const headers = { ...rule.headers };
  for (const [name, values] of Object.entries(rule.filter?.headers ?? {})) {
    headers[name] = Array.isArray(values) ? values[0] ?? "" : values;
  }
  return { eventName, payload, ...(Object.keys(headers).length && { headers }) };
}

export type EventMode = "validate" | "test" | "save";

export function eventRequest(mode: EventMode, rows: WorkflowEventRule[], inputs: WorkflowEventFields,
  revision: number, sample?: WorkflowEventSample, legacyRevision?: string) {
  checkEventDraft(rows, mode === "test" ? sample : undefined, inputs);
  if (mode === "test" && !sample) throw new Error("Choose an example first.");
  return {
    action: mode === "save" ? "bind_events" : "preview", revision,
    // Electron preserves undefined properties, but the owner accepts JSON values only.
    triggers: JSON.parse(JSON.stringify(rows)) as WorkflowEventRule[],
    ...(mode === "test" && { sample }), ...(legacyRevision && { legacyRevision }),
  };
}
