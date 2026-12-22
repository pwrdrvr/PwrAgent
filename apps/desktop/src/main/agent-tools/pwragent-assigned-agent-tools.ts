import { ASSIGNED_AGENT_SLUG_PATTERN } from "@pwragent/shared/assigned-agents";
import { factorySelectionSchema, parseFactorySelection } from "@pwragent/shared/turn-routing";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { isAppServerBackendKind } from "@pwragent/shared/contracts/navigation";
import { workflowObject } from "@pwragent/shared/workflow-graph";
import { SCRIPT_CONNECTOR_GRANT_PATTERN } from "@pwragent/shared/script-tools";
import { redactSecretStringValue } from "../util/redact-mcp-tool-args";
import { agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition } from "./agent-tool-definition";

const string = { type: "string", minLength: 1, maxLength: 256 };
const slug = { ...string, pattern: ASSIGNED_AGENT_SLUG_PATTERN };
const roleTool = /^(?!mcp__)[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const scope = { type: "string", enum: ["profile", "project"] };
const key = { slug, scope, projectKey: { type: "string" } };
const operations = {
  assigned_agent_list: ["List profile roles and this project's overrides.", {}, []],
  assigned_agent_get: ["Read a role. Project bindings take precedence unless scope is specified.", key, ["slug"]],
  assigned_agent_delete: ["Remove a role without deleting its history.", key, ["slug", "scope"]],
  assigned_agent_upsert: ["Define a persistent singleton or fresh isolated persona. Project scope uses this thread's project. toolAllowlist names PwrAgent tools.", {
    ...key, name: string, description: { type: "string", maxLength: 2048 },
    mode: { type: "string", enum: ["singleton", "isolated"] },
    defaultBackend: string, defaultModel: string, defaultReasoningEffort: string, instructionsTemplateId: string,
    toolAllowlist: {
      type: "array", maxItems: 256,
      items: { type: "string", anyOf: [{ pattern: roleTool.source }, { pattern: SCRIPT_CONNECTOR_GRANT_PATTERN.source }] },
      description: "Exact owner tool names. For a script connector also grant mcp__<connectionId>__<toolName>.",
    },
  }, ["slug", "scope", "name", "description", "mode", "defaultBackend", "defaultModel", "defaultReasoningEffort"]],
  assigned_agent_dispatch: ["Run a task and wait for completion. Singletons queue in order. Pass flat template variables in vars.", {
    ...key, selection: factorySelectionSchema, task: { type: "string", minLength: 1 }, title: string,
    vars: { type: "object", additionalProperties: { type: ["number", "boolean", "string"] } },
  }, ["slug", "task"]],
  task_lineage_get: ["Read this thread's tasks, optionally scoped to one turn. Limit controls displayed tasks. Totals always include all descendants.",
    { turnId: string, limit: { type: "integer", minimum: 1, maximum: 1000 } }, []],
} as const;

type Operation = keyof typeof operations;
export function assignedAgentRequiresFullAccess(name: string) {
  return Object.hasOwn(operations, name);
}
export type AssignedAgentHandler = (name: Operation, args: Record<string, unknown>, caller: AgentToolCallContext) => Promise<unknown>;

export function assignedAgentTools(handler?: AssignedAgentHandler): AgentToolDefinition[] {
  if (!handler) return [];
  return (Object.keys(operations) as Operation[]).map((name) => {
    const [description, properties, required] = operations[name];
    return {
      name, description, namespace: PWRAGENT_TOOL_NAMESPACE, deferLoading: true,
      annotations: { readOnlyHint: /_(get|list)$/.test(name) },
      inputSchema: { type: "object", properties, required, additionalProperties: false },
      async dispatch(args, caller) {
        try {
          workflowObject(args, Object.keys(properties));
          for (const field of required) if (!Object.hasOwn(args, field)) throw new Error("Missing " + field);
          for (const [field, value] of Object.entries(args)) {
            if (field === "selection") {
              parseFactorySelection(value);
              continue;
            }
            const valid = field === "limit" ? typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 1000
              : field === "vars" ? Object.values(workflowObject(value)).every((v) =>
              typeof v === "string" || typeof v === "boolean" || Number.isFinite(v))
              : field === "toolAllowlist" ? Array.isArray(value) && value.length <= 256
                && value.every((tool) => typeof tool === "string" && (roleTool.test(tool) || SCRIPT_CONNECTOR_GRANT_PATTERN.test(tool)))
              : typeof value === "string" && (field === "description" || !!value.trim())
                && value.length <= (field === "task" ? 100000 : field === "description" || field === "projectKey" ? 2048 : 256)
                && (field !== "slug" || new RegExp(slug.pattern).test(value))
                && (field !== "scope" || scope.enum.includes(value))
                && (field !== "mode" || value === "singleton" || value === "isolated")
                && (field !== "defaultBackend" || isAppServerBackendKind(value));
            if (!valid) throw new Error("Invalid " + field);
          }
          return agentToolSuccess(await handler(name, args, caller));
        } catch (error) {
          return agentToolFailure({ code: "invalid_arguments", message: error instanceof Error
            ? redactSecretStringValue(error.message).slice(0, 512) : "Assigned agent request failed" });
        }
      },
    };
  });
}
