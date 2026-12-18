import { createHash } from "node:crypto";
import { workflowCheck, workflowNumber, workflowObject, workflowTypedValue, type WorkflowGraph } from "@pwragent/shared/workflow-graph";
import {
  workflowEventKey, workflowForgeStockEvents, type WorkflowEventRule, type WorkflowInbound, type WorkflowPreview,
} from "@pwragent/shared/workflow-setup";

import { checkCatalogRule } from "./workflow-event-match";

const inboundFields = ["platform", "connectionId", "conversationId", "actorId", "text", "id"];

export function eventRules(raw: unknown, graph: WorkflowGraph, availability: WorkflowPreview["availability"]) {
  workflowCheck(Array.isArray(raw) && raw.length <= 16, "event rules (maximum 16)");
  for (const rule of raw) {
    const r = workflowObject(rule);
    const inbound = r.kind === "inbound_message";
    const catalog = r.kind === "event";
    workflowCheck(catalog || inbound || r.kind === "turn_completed", "event kind");
    workflowCheck(typeof r.enabled === "boolean", "enabled");
    if (r.cooldownMs !== undefined && r.cooldownMs !== 0) workflowNumber(r.cooldownMs, 604_800_000);
    if (catalog) {
      checkCatalogRule(r, graph);
    } else {
      const required = inbound ? ["platform", "actorId", "conversationId"] : ["turnId"];
      const optional = inbound ? ["prefix", "connectionId"] : [];
      workflowObject(r, ["kind", "input", "enabled", "cooldownMs", ...required, ...optional]);
      for (const key of [...required, ...optional.filter(key => Object.hasOwn(r, key))]) {
        const field = r[key];
        workflowCheck(typeof field === "string" && field.trim() && field.length <= 256 && !field.includes("\0"), key);
      }
      const input = workflowObject(r.input, Object.keys(graph.inputs));
      for (const [key, type] of Object.entries(graph.inputs)) {
        if (inbound && inboundFields.includes(key)) {
          workflowCheck(type === "string" && !Object.hasOwn(input, key), "message supplies " + key + " as string");
        } else {
          workflowCheck(Object.hasOwn(input, key), "event input " + key);
          workflowTypedValue(input[key], type);
        }
      }
    }
    if (!r.enabled) continue;
    workflowCheck(catalog ? availability.events : inbound ? availability.inbound_message : availability.turn_completed, "event source unavailable");
    workflowCheck(!Object.hasOwn(workflowForgeStockEvents, graph.slug) && graph.slug !== "dreaming", "protected workflow");
    for (const node of graph.nodes) {
      const action = node.type === "foreach" ? node.action : node;
      workflowCheck(action.type !== "tool" || !action.name.startsWith("merge_conflict_"), "owner-only merge stage");
      if (inbound || catalog) {
        // Message text is data only. No recursive workflows, host tools, model
        // turns, approval prompts or script special cases on this path.
        workflowCheck(node.type === "match" || (node.type === "script" && node.pin && !node.inference
          && availability.scriptPins && !node.slug.startsWith("dreaming-") && node.slug !== "workflow-preflight"),
        "messages require predicates or pinned, capability-free scripts");
      }
    }
  }
  return raw as WorkflowEventRule[];
}

export function messageSource(event: WorkflowInbound) {
  const { platform, connectionId, conversationId, actorId, id, text } = event;
  if (![platform, connectionId ?? "default", conversationId, actorId, id]
    .every(value => typeof value === "string" && value.length > 0 && value.length <= 512)
    || typeof text !== "string" || text.length > 32768) return;
  const selector = workflowEventKey({ kind: "inbound_message", platform, connectionId, conversationId, actorId, enabled: true, input: {} });
  return {
    selector, text,
    dynamic: { platform, connectionId: connectionId ?? "", conversationId, actorId, id, text },
    fingerprint: createHash("sha256").update(JSON.stringify([selector, event.sourceKey ?? id])).digest("hex"),
  };
}

export function eventInput(graph: WorkflowGraph, rule: WorkflowEventRule, message?: WorkflowInbound) {
  const input = { ...rule.input };
  if (message) {
    for (const key of inboundFields) {
      if (Object.hasOwn(graph.inputs, key)) input[key] = message[key as keyof WorkflowInbound];
    }
  }
  return input;
}
