import { validateAutomationScheduleDefinition, type AutomationScheduleDefinition } from "@pwragent/shared/contracts/automations";
import type { MergeConflictWorkflowSettings } from "@pwragent/shared/contracts/settings";
import { workflowCheck, workflowKey, workflowNumber, workflowObject, type WorkflowData, type WorkflowGraph } from "@pwragent/shared/workflow-graph";
import {
  effectiveSetup, workflowForgeEvents, workflowForgeInputType, workflowForgeStockEvents,
  type WorkflowBinding, type WorkflowPreview,
} from "@pwragent/shared/workflow-setup";
import { createHash } from "node:crypto";
import { testEvent } from "./workflow-event-match";
import { eventRules } from "./workflow-events";
import { posix, win32 } from "node:path";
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
  if (b.enabled && graph.nodes.some(node => {
    const action = node.type === "foreach" ? node.action : node;
    return action.type === "tool" && action.name.startsWith("merge_conflict_");
  })) {
    workflowCheck(b.kind === "forge" && b.event === "merge-conflict", "live merge-conflict event required for owner-only stages");
  }
  for (const [key, type] of Object.entries(graph.inputs)) {
    const injected = b.kind === "forge" && workflowForgeInputType(key);
    if (injected) {
      if (b.enabled && key === "commentId") workflowCheck(b.event === "pr-review", "only PR review supplies commentId");
      if (b.enabled && key === "continuation") workflowCheck(b.event === "pr-merged", "only PR merged supplies continuation");
      workflowCheck(type === injected && !Object.hasOwn(input, key), "Forge supplies " + key + " as " + injected);
      continue;
    }
    const value = input[key];
    workflowCheck(Object.hasOwn(input, key) && value !== null && (Array.isArray(value) ? "array" : typeof value) === type
      && (typeof value !== "number" || Number.isFinite(value)),
      "trigger input " + key);
  }
  if (b.kind === "forge") {
    workflowObject(b, ["kind", "enabled", "input", "event", "scope", "projects"]);
    const event = workflowForgeEvents.find(value => value === b.event);
    workflowCheck(event, "Forge event");
    if (b.enabled && Object.hasOwn(workflowForgeStockEvents, graph.slug)) {
      workflowCheck(event === workflowForgeStockEvents[graph.slug], "event for this stock workflow");
    }
    const { scope, projects } = b;
    workflowCheck(scope === "only" || scope === "all" || scope === "except", "Forge scope");
    workflowCheck(Array.isArray(projects) && (scope === "all") === (projects.length === 0)
      && new Set(projects).size === projects.length && projects.every(key => typeof key === "string"
        && !key.includes("\0") && (posix.isAbsolute(key) || win32.isAbsolute(key))), "Forge project paths");
    return { kind: b.kind, enabled: b.enabled, input, event, scope, projects };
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

/** Inspect the shortest path to each pinned graph once. Limit synchronous
 * reads even if a small graph references many other large graphs. */
export function connectorNodes(root: WorkflowGraph, load: (slug: string, version: number) => WorkflowGraph) {
  const nodes: WorkflowGraph["nodes"] = [];
  const pending = [{ graph: root, depth: 1 }];
  const seen = new Set([root.slug + "@" + root.version]);
  let incomplete = false;
  for (const { graph, depth } of pending) {
    for (const node of graph.nodes) {
      if (node.type === "sub_workflow") {
        const key = node.slug + "@" + node.version;
        if (seen.has(key)) continue;
        // The engine admits eight frames. Bound a Setup read to 32 graph
        // definitions (including failures) and one graph's worth of pins.
        if (depth >= 8 || seen.size >= 32) {
          incomplete = true;
          continue;
        }
        seen.add(key);
        try {
          pending.push({ graph: load(node.slug, node.version), depth: depth + 1 });
        } catch {
          incomplete = true;
        }
        continue;
      }
      const action = node.type === "foreach" ? node.action : node;
      if (action.type !== "script" || !action.pin) continue;
      if (nodes.length >= 128) return { nodes, incomplete: true };
      nodes.push(graph === root ? node : { ...node, id: graph.slug + "@" + graph.version + "/" + node.id });
    }
  }
  return { nodes, incomplete };
}

export function configureWorkflow(
  store: WorkflowGraphStore, actor: WorkflowActor, args: WorkflowData,
  availability: WorkflowPreview["availability"], changed: () => void,
  legacy?: MergeConflictWorkflowSettings,
  loadedGraph?: WorkflowGraph,
): WorkflowPreview {
  const slug = workflowKey(args.slug);
  const version = workflowNumber(args.version);
  const graph = loadedGraph ?? store.get(slug, version);
  const schema = graph.setup ?? {};
  const saved = store.setup.read(actor, slug, version, {
    priorTriggers: args.action === "read" || args.action === "preview" || args.action === "validate",
  });
  // Old profiles have no Agent or project selection. Seed editable values on
  // first setup only. Neither reading TOML nor resetting a setup arms a trigger.
  let source: WorkflowPreview["legacy"];
  if (!saved.revision && graph.nodes.some(node => node.type === "tool" && node.name === "merge_conflict_push")) {
    const invalid: string[] = [];
    if (legacy?.workflowSlug === slug) {
      const { thresholds, verificationPolicy, modelPlan } = legacy;
      const imported = { ...thresholds, highRiskPathPatterns: thresholds.highRiskPathPatterns.join("\n"),
        verificationPolicy, classifier: modelPlan.classifier, judge: modelPlan.judge };
      for (const [key, value] of Object.entries(imported)) {
        const field = schema[key];
        if (!field) continue;
        try {
          effectiveSetup({ [key]: field }, { [key]: value });
          checkWorkflowData(value);
          saved.values[key] = value;
        } catch {
          // Never silently truncate a protection rule or block access to Reset.
          invalid.push(key);
        }
      }
    }
    // TOML can reload independently of the workflow revision. Include an
    // empty import so a newly matching legacy rule also invalidates preview.
    source = { invalid, revision: createHash("sha256").update(JSON.stringify([saved.values, invalid])).digest("hex") };
  }
  if (args.legacyRevision !== undefined && args.legacyRevision !== source?.revision) {
    throw new Error("Git Settings changed. Preview the workflow again before saving.");
  }
  const latestVersion = store.versions(slug)[0];
  const { action } = args;
  const describe = (state: typeof saved): WorkflowPreview => {
    const result = effectiveSetup(schema, state.values);
    const pending = !state.revision && source;
    return { ...state, scope: "agent", schema, ...result, valid: !result.missing.length && !(pending && pending.invalid.length),
      ...(pending && { legacy: pending }), availability, latestVersion };
  };
  workflowCheck(args.sample === undefined || action === "preview" || action === "validate", "sample requires preview");
  if (action === "read") return describe(saved);
  workflowCheck(args.revision === saved.revision, "setup conflict. Refresh before saving.");
  workflowCheck(!saved.priorBinding || action !== "patch", "pause the previous version’s trigger before editing");
  const next = { ...saved, values: { ...saved.values } };
  const previewing = action === "preview" || action === "validate";
  const proposing = action === "bind" || (previewing && args.binding !== undefined);
  const updatingEvents = action === "bind_events" || (previewing && args.triggers !== undefined);
  if (action === "pause_all") {
    workflowCheck(saved.activeVersion === version, "pause active version");
    next.triggers = saved.triggers?.map(rule => ({ ...rule, enabled: false }));
    if (next.binding) next.binding = { ...next.binding, enabled: false };
    next.nextAt = undefined;
  } else if (updatingEvents) {
    workflowCheck(!proposing && !saved.priorBinding, "pause the previous trigger first");
    checkWorkflowData(args.triggers ?? null);
    next.triggers = eventRules(args.triggers, graph, availability);
  } else if (action === "reset") {
    next.triggers = undefined;
    next.values = {};
    next.binding = undefined;
    next.nextAt = undefined;
    next.delivered = false;
  } else if (proposing) {
    const binding = bindingOf(args.binding, graph);
    workflowCheck(!binding.enabled || availability[binding.kind], "trigger unavailable on this owner");
    if (binding.kind === "forge") {
      workflowCheck(version === latestVersion || (!binding.enabled && saved.activeVersion === version),
        "setup conflict. Refresh before saving.");
      if (previewing) store.setup.checkForge(actor, slug, binding);
    }
    next.binding = binding;
    next.delivered = false;
    next.nextAt = binding.enabled && binding.kind === "schedule"
      ? computeNextAutomationRunAt(binding.schedule, Date.now()) : undefined;
  } else workflowCheck(previewing || action === "patch", "setup operation");
  // Legacy trigger binds consume the existing setup. A value-only request
  // and a Forge bind accept a patch, identically for previews and saves.
  if (action !== "pause_all" && action !== "reset" && (!proposing || next.binding?.kind === "forge")) {
    // Publishing a successor never changes the live rule. An explicit upgrade
    // carries only still-declared keys and revalidates after applying the patch,
    // so an incompatible key can be replaced or cleared in the same request.
    if (saved.priorForgeValues && saved.activeVersion !== undefined && saved.activeVersion < version && version === latestVersion) {
      if (saved.priorForge?.event === "merge-conflict" && saved.priorForgeValues.requireDatabaseMigrationCheck === true
        && schema.requireDatabaseMigrationCheck?.type !== "boolean") {
        throw new Error("v" + version + " lacks the database migration check required by v" + saved.activeVersion
          + ". Restore the check before moving the trigger.");
      }
      for (const [key, value] of Object.entries(saved.priorForgeValues)) {
        if (Object.hasOwn(schema, key)) next.values[key] = value;
      }
    }
    const values = workflowObject(args.values ?? {}, Object.keys(schema));
    checkWorkflowData(values);
    if (source) {
      const unresolved = source.invalid.filter(key => !Object.hasOwn(values, key) && !Object.hasOwn(next.values, key));
      if (unresolved.length) {
        throw new Error("Edit or reset incompatible Git Settings before saving. " + unresolved.map(key => schema[key]!.label).join(", "));
      }
      source.invalid = [];
    }
    for (const [key, value] of Object.entries(values)) {
      if (value === null) delete next.values[key];
      else next.values[key] = value;
    }
  }
  // Persist the requirement even when the graph supplied a true default.
  // A later definition can change defaults but cannot downgrade this binding.
  if (next.binding?.kind === "forge" && next.binding.event === "merge-conflict"
    && schema.requireDatabaseMigrationCheck?.default === true && next.values.requireDatabaseMigrationCheck === undefined) {
    next.values.requireDatabaseMigrationCheck = true;
  }
  const primary = next.binding;
  workflowCheck(primary?.kind !== "turn_completed" || !primary.enabled || !next.triggers?.some(rule =>
    rule.enabled && rule.kind === "turn_completed" && rule.turnId === primary.turnId), "duplicate primary turn trigger");
  const preview = describe(next);
  if (args.sample !== undefined) preview.eventTest = testEvent(graph, next.triggers ?? [], args.sample);
  if (previewing) return preview;
  workflowCheck(action === "reset" || !preview.missing.length || (action === "bind" && !next.binding?.enabled),
    "missing required setup: " + preview.missing.join(", "));
  const pause = action === "pause_all" || action === "bind" && !next.binding?.enabled && saved.activeVersion === version;
  store.setup.commit(actor, slug, next, pause ? "pause" : updatingEvents ? "patch" : String(action), Date.now());
  changed();
  return describe(store.setup.read(actor, slug, version, { priorTriggers: true }));
}
