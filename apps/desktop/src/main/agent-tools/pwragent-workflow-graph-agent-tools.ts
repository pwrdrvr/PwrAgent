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
  description: "script, tool, decision, match, foreach, wait, approval, sub_workflow or agent_turn. Use waitForCompletion:false to request a taskId. For agent_turn specify template with optional nested vars or a literal prompt alone, costUsd and selection with optional worker (worker, role or unassigned), reason and model (concrete, profile or group). Use routing_rule_test for schema and preview. Do not combine selection with target.agent or inline model fields. Use $setup.key, $input.key, $nodes.id.key and $item in args. Optional script pin {revision,scope?,version?,sourceHash?} uses script_get SHA-256 revision. Check workflow_setup availability first. Inspect a starter with workflow_get.",
};
const graph = {
  type: "object", additionalProperties: false, required: ["id", "slug", "version", "inputs", "nodes", "edges", "limits"],
  properties: {
    id: slug, slug, version, inputs: data,
    setup: { type: "object", maxProperties: 64, description: "Persistent Agent settings keyed by parameter name. Use setup.key in predicates. Use opaque IDs for references.",
      additionalProperties: { type: "object", required: ["type", "label"], additionalProperties: false, properties: {
        type: { type: "string", enum: ["string", "integer", "number", "boolean", "choice", "scriptRef", "agentRef", "apiKeyRef"] },
        label: { type: "string" }, description: { type: "string" }, required: { type: "boolean" },
        default: { type: ["string", "number", "boolean"] }, min: { type: "number" }, max: { type: "number" },
        choices: { type: "array", items: { type: "string" } },
        format: { type: "string", enum: ["prompt", "selector"] },
      } } },
    nodes: { type: "array", items: node },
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
  workflow_copy: ["Copy an immutable graph into a new profile definition. Setup and triggers remain private.", {
    slug, version, newSlug: slug, newId: slug,
  }, ["slug", "version", "newSlug", "newId"]],
  workflow_versions: ["List published graph version numbers, newest first.", { slug }, ["slug"]],
  workflow_setup: ["Read schema, revision, trigger availability and effective Agent setup. Supply revision from read for other actions. Preview and validate never write. Patch values by key (null clears), reset clears setup and binding. Bind one trigger with {kind:'schedule',schedule:{kind:'interval',every:5,unit:'minutes'},enabled:true,input:{}} or {kind:'turn_completed',turnId,enabled,input} for one local completion. Disable with enabled:false. Use only opaque references, never credentials. "
    + "Preview then bind {kind:'forge',enabled:true,event:'pr-review',scope:'only',projects:['/repo'],input:{}} as a Full Access Agent. Events: merge-conflict, ci-failure, pr-review, pr-merged. Use exact project paths. One profile default per event (all with [] or except with paths). Only overrides it for listed projects. Forge supplies declared number, prKey, url, headSha, baseRefName, baseSha, project, branch, kind, commentId and continuation inputs. Provide remaining inputs. Bind latestVersion with values to replace priorForge. Stock graphs bind directly, use workflow_copy to edit. "
    + "For imported Git settings, pass preview.legacy.revision as legacyRevision when binding. Replace or reset invalid keys before preview. "
    + "The linked Agent needs the corresponding prompt and routing tool grants. Inspect prompts with prompt_template_list, prompt_template_get and prompt_template_preview. Use routing_rule_list for rules and stockSelectors, then routing_rule_test to preview routing.", {
    slug, version, action: { type: "string", enum: ["read", "preview", "validate", "patch", "reset", "bind"] },
    revision: { type: "integer", minimum: 0 }, legacyRevision: { type: "string" }, values: data, binding: data,
  }, ["slug", "version", "action"]],
  workflow_patch_node: ["Replace an existing node by ID against the specified version and publish its successor.", { slug, version, node }, ["slug", "version", "node"]],
  workflow_get: ["Read a graph version, default latest.", { slug, version }, ["slug"]],
  workflow_list: ["List available graphs and their latest versions.", {}, []],
  workflow_validate: ["Check a graph without executing or publishing it. The first node is the entry. Wire each port to one node or named exit.", { graph }, ["graph"]],
  workflow_trigger: ["Start a bounded workflow as this Agent. Use slug dreaming with no input for reviewable optimization proposals, or schedule the dreaming script in Automations. Cost caps apply to reserved costs. Inspect workflow_runs for progress.", { slug, version, input: data,
    setupRevision: { type: "integer", minimum: 0, description: "Refuse if Agent setup changed after preview." } }, ["slug"]],
  workflow_task_start: ["Delegate once per stepId in this Agent turn. Wait through Continue After by default or set waitForCompletion false for a handle. A redirected_to_todo result has no worker. Use a new stepId for new work.", {
    stepId: slug, timeoutMs: { type: "integer", minimum: 1, maximum: 604800000 },
    waitForCompletion: { type: "boolean", default: true }, task: { type: "string", minLength: 1, maxLength: 16384 },
    title: { type: "string" }, backend: { type: "string" }, model: { type: "string" },
    reasoningEffort: { type: "string" }, serviceTier: { type: "string" },
  }, ["stepId", "timeoutMs", "task"]],
  workflow_task_get: ["Read a delegated task's current status, deadline and child turn by taskId. Does not fetch assignments.", { taskId: runId }, ["taskId"]],
  workflow_task_cancel: ["Cancel this Agent's task by taskId and request interruption of its exact turn. Terminal tasks are unchanged.", { taskId: runId }, ["taskId"]],
  workflow_runs: ["List this thread's recent runs. Include runId for the last 100 step checkpoints. Filter by slug.", { runId, slug,
    baseline: { type: "string", enum: ["smol", "regular", "smart", "ultra"] } }, []],
  workflow_cancel: ["Cancel this thread's active workflow and abort pending work.", { runId }, ["runId"]],
  workflow_retry: ["Start a new attempt using the pinned version and inputs. Default entry reruns a failed or cancelled run from the beginning and may repeat earlier effects. Use failed_step only when workflow_runs shows failedStepRetry. Unsafe effects can prevent retry.", {
    runId, from: { type: "string", enum: ["entry", "failed_step"] },
  }, ["runId"]],
} as const;

export function validateWorkflowRequest(name: Operation, args: WorkflowData) {
  workflowObject(args, Object.keys(operations[name][1]));
  for (const key of operations[name][2]) if (!Object.hasOwn(args, key)) throw new Error("Missing " + key);
  if (name === "workflow_retry" && args.from !== undefined && args.from !== "entry" && args.from !== "failed_step") {
    throw new Error("Invalid workflow retry starting point");
  }
  if (args.runId !== undefined && (typeof args.runId !== "string" || !/^[a-f0-9-]{36}$/.test(args.runId))) {
    throw new Error("Invalid run ID");
  }
}

type Operation = keyof typeof operations;
const readOnly = new Set<Operation>([
  "automation_savings_summary", "workflow_list", "workflow_get", "workflow_versions", "workflow_validate", "workflow_runs", "workflow_task_get",
]);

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
          validateWorkflowRequest(name, args);
          return agentToolSuccess(await handler(name, args, context));
        } catch (error) {
          return agentToolFailure({ code: "invalid_arguments", message: error instanceof Error
            ? redactSecretStringValue(error.message).slice(0, 512) : "Workflow request failed" });
        }
      },
    };
  });
}
