import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import {
  workflowObject, type WorkflowData,
} from "@pwragent/shared/workflow-graph";
import {
  agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition,
} from "./agent-tool-definition";
import { redactSecretStringValue } from "../util/redact-mcp-tool-args";

const slug = { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$" };
const version = { type: "integer", minimum: 1 };
const runId = { type: "string", pattern: "^[a-f0-9-]{36}$" };
const data = { type: "object", additionalProperties: true };
const node = {
  ...data, required: ["id", "type", "timeoutMs"],
  description: "script, tool, decision, match, foreach, wait, approval, sub_workflow or agent_turn. For assigned roles use target.agent with template, vars and costUsd instead of inline model settings. Use $input.key, $nodes.id.key and $item in args. Inspect a starter with workflow_get.",
};
const graph = {
  type: "object", additionalProperties: false, required: ["id", "slug", "version", "inputs", "nodes", "edges", "limits"],
  properties: {
    id: slug, slug, version, inputs: data, nodes: { type: "array", items: node },
    edges: { type: "array", items: { type: "object", additionalProperties: false,
      properties: { from: slug, port: slug, to: slug, exit: slug }, required: ["from", "port"] } },
    limits: { type: "object", additionalProperties: false, required: ["maxIterations", "maxStepsPerRun"],
      properties: { maxIterations: version, maxStepsPerRun: version, maxCostUsd: { type: "number", minimum: 0 } } },
  },
};
const operations = {
  automation_savings_summary: ["Read profile automation savings in UTC. Presets model avoided turns. Estimates are separate from measured usage.", {
    days: { type: "integer", enum: [7, 30, 90] },
    baseline: { type: "string", enum: ["smol", "regular", "smart", "ultra"] },
  }, []],
  workflow_upsert: ["Publish the next immutable graph version, beginning at 1. Copy starters under new IDs and slugs.", { graph }, ["graph"]],
  workflow_patch_node: ["Replace an existing node by ID against the specified version and publish its successor.", { slug, version, node }, ["slug", "version", "node"]],
  workflow_get: ["Read a graph version, default latest.", { slug, version }, ["slug"]],
  workflow_list: ["List available graphs and their latest versions.", {}, []],
  workflow_validate: ["Check a graph without executing or publishing it. The first node is the entry. Wire each port to one node or named exit.", { graph }, ["graph"]],
  workflow_trigger: ["Start a bounded workflow as this Agent. Use slug dreaming with no input for reviewable optimization proposals, or schedule the dreaming script in Automations. Cost caps apply to reserved costs. Inspect workflow_runs for progress.", { slug, version, input: data }, ["slug"]],
  workflow_runs: ["List this thread's recent runs. Include runId for the last 100 step checkpoints.", { runId }, []],
  workflow_cancel: ["Cancel this thread's active workflow and abort pending work.", { runId }, ["runId"]],
  workflow_retry: ["Start a new run from entry using a failed or cancelled run's version and inputs. Earlier effects may repeat.", { runId }, ["runId"]],
} as const;

type Operation = keyof typeof operations;
const readOnly = new Set<Operation>(["automation_savings_summary", "workflow_list", "workflow_get", "workflow_validate", "workflow_runs"]);

export function workflowRequiresFullAccess(name: string) {
  return Object.hasOwn(operations, name) && !readOnly.has(name as Operation);
}
export type WorkflowHandler = (name: Operation, args: WorkflowData, caller: AgentToolCallContext) => Promise<unknown>;
export function workflowTools(handler?: WorkflowHandler): AgentToolDefinition[] {
  if (!handler) return [];
  return (Object.keys(operations) as Operation[]).map((name) => {
    const [description, properties, required] = operations[name];
    return {
      name, description, namespace: PWRAGENT_TOOL_NAMESPACE, deferLoading: true,
      annotations: { readOnlyHint: readOnly.has(name) },
      inputSchema: { type: "object", additionalProperties: false, properties, required },
      async dispatch(args, context) {
        try {
          workflowObject(args, Object.keys(properties));
          for (const key of required) if (!Object.hasOwn(args, key)) throw new Error("Missing " + key);
          if (args.runId !== undefined && (typeof args.runId !== "string" || !/^[a-f0-9-]{36}$/.test(args.runId))) {
            throw new Error("Invalid run ID");
          }
          return agentToolSuccess(await handler(name, args, context));
        } catch (error) {
          return agentToolFailure({ code: "invalid_arguments", message: error instanceof Error
            ? redactSecretStringValue(error.message).slice(0, 512) : "Workflow request failed" });
        }
      },
    };
  });
}
