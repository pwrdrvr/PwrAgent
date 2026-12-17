import { validateAutomationScheduleDefinition, type AutomationScheduleDefinition } from "@pwragent/shared/contracts/automations";
import { workflowCheck, workflowKey, workflowNumber, workflowObject, type WorkflowData, type WorkflowGraph } from "@pwragent/shared/workflow-graph";
import { effectiveSetup, type WorkflowBinding, type WorkflowPreview } from "@pwragent/shared/workflow-setup";
import type { WorkflowActor } from "@pwragent/owner-core/workflow-graph-engine";
import type { WorkflowGraphStore } from "../storage/desktop-workflow-graph-storage";
import { computeNextAutomationRunAt } from "../automations/automation-schedule";
import { isSecretFieldName } from "@pwragent/shared/secret-field-names";
import { redactSecretStringValue } from "../util/redact-mcp-tool-args";

// The tool display formatter truncates at depth eight. Definitions are
// editable JSON, so preserve every supported level while masking secrets.
export function redactWorkflowData(value: unknown, depth = 0): unknown {
  workflowCheck(depth <= 24, "nesting");
  if (typeof value === "string") return redactSecretStringValue(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(item => redactWorkflowData(item, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) =>
    [key, isSecretFieldName(key) ? "[redacted]" : redactWorkflowData(item, depth + 1)]));
}

export function checkWorkflowData(value: unknown) {
  const json = JSON.stringify(value);
  workflowCheck(json.length <= 131072 && json === JSON.stringify(redactWorkflowData(value))
    && !/(?:sk-[A-Za-z0-9_-]{18,}|github_pat_|gh[pousr]_[a-zA-Z0-9]{16,}|AKIA[A-Z0-9]{16})/.test(json),
  "data contains a credential, excessive depth or unsupported values");
}

function bindingOf(raw: unknown, graph: WorkflowGraph): WorkflowBinding {
  const b = workflowObject(raw);
  workflowCheck(typeof b.enabled === "boolean", "binding status");
  checkWorkflowData(raw);
  const input = workflowObject(b.input, Object.keys(graph.inputs));
  for (const [key, type] of Object.entries(graph.inputs)) {
    const value = input[key];
    workflowCheck(Object.hasOwn(input, key) && value !== null && (Array.isArray(value) ? "array" : typeof value) === type,
      "trigger input " + key);
  }
  if (b.kind === "turn_completed") {
    workflowObject(b, ["kind", "enabled", "input", "turnId"]);
    workflowCheck(typeof b.turnId === "string" && b.turnId.trim() && b.turnId.length <= 256, "turn");
    return { kind: b.kind, enabled: b.enabled, input, turnId: b.turnId };
  }
  workflowObject(b, ["kind", "enabled", "input", "schedule"]);
  workflowCheck(b.kind === "schedule", "trigger source");
  const schedule = workflowObject(b.schedule) as AutomationScheduleDefinition;
  if (schedule.kind === "interval") {
    workflowObject(schedule, ["kind", "every", "unit"]);
    workflowNumber(schedule.every, 8760);
  } else {
    workflowCheck(schedule.kind === "weekly" || schedule.kind === "weekdays", "schedule");
    workflowObject(schedule, schedule.kind === "weekly" ? ["kind", "daysOfWeek", "timeOfDay"] : ["kind", "timeOfDay"]);
    workflowObject(schedule.timeOfDay, ["hour", "minute"]);
    if (schedule.kind === "weekly") workflowCheck(Array.isArray(schedule.daysOfWeek), "weekdays");
  }
  workflowCheck(validateAutomationScheduleDefinition(schedule).ok, "schedule");
  return { kind: b.kind, enabled: b.enabled, input, schedule };
}

export function configureWorkflow(
  store: WorkflowGraphStore, actor: WorkflowActor, args: WorkflowData,
  availability: WorkflowPreview["availability"], changed: () => void,
): WorkflowPreview {
  const slug = workflowKey(args.slug);
  const version = workflowNumber(args.version);
  const graph = store.get(slug, version);
  const schema = graph.setup ?? {};
  const saved = store.setup.read(actor, slug, version);
  const { action } = args;
  const describe = (state: typeof saved): WorkflowPreview => {
    const result = effectiveSetup(schema, state.values);
    return { ...state, scope: "agent", schema, ...result, valid: !result.missing.length, availability };
  };
  if (action === "read") return describe(saved);
  workflowCheck(args.revision === saved.revision, "setup conflict. Refresh before saving.");
  workflowCheck(!saved.priorBinding || action !== "patch", "pause the previous version’s trigger before editing");
  const next = { ...saved, values: { ...saved.values } };
  if (action === "reset") {
    next.values = {};
    next.binding = undefined;
    next.nextAt = undefined;
    next.delivered = false;
  } else if (action === "bind") {
    const binding = bindingOf(args.binding, graph);
    workflowCheck(!binding.enabled || availability[binding.kind], "trigger unavailable on this owner");
    next.binding = binding;
    next.delivered = false;
    next.nextAt = binding.enabled && binding.kind === "schedule"
      ? computeNextAutomationRunAt(binding.schedule, Date.now()) : undefined;
  } else {
    workflowCheck(action === "preview" || action === "validate" || action === "patch", "setup operation");
    const values = workflowObject(args.values ?? {}, Object.keys(schema));
    checkWorkflowData(values);
    for (const [key, value] of Object.entries(values)) {
      if (value === null) delete next.values[key];
      else next.values[key] = value;
    }
  }
  const preview = describe(next);
  if (action === "validate" || action === "preview") return preview;
  workflowCheck(action === "reset" || !preview.missing.length || (action === "bind" && !next.binding?.enabled),
    "missing required setup: " + preview.missing.join(", "));
  const pause = action === "bind" && !next.binding?.enabled && saved.activeVersion === version;
  store.setup.commit(actor, slug, next, pause ? "pause" : String(action), Date.now());
  changed();
  return describe(store.setup.read(actor, slug, version));
}
