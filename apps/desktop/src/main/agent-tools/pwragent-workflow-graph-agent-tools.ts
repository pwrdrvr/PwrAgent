import { workflowEventCatalog } from "@pwragent/shared/workflow-event-catalog";
import { factoryAgent, factorySelectionSchema, parseFactorySelection } from "@pwragent/shared/turn-routing";
import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import {
  workflowObject, workflowRetryTools, type WorkflowData,
} from "@pwragent/shared/workflow-graph";
import {
  agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition,
} from "./agent-tool-definition";
import { redactSecretStringValue } from "../util/redact-mcp-tool-args";

const slug = { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$" };
const version = { type: "integer", minimum: 1 };
const runId = { type: "string", pattern: "^[a-f0-9-]{36}$" };
const data = { type: "object", additionalProperties: true };
const eventName = { type: "string", enum: workflowEventCatalog.map(item => item.name) };
const strings = { type: "object", maxProperties: 32, additionalProperties: { type: "string" } };
const trigger = {
  ...data, required: ["kind", "enabled", "input"],
  properties: {
    kind: { type: "string", enum: ["turn_completed", "inbound_message", "event"] },
    enabled: { type: "boolean" }, input: data, cooldownMs: { type: "integer", minimum: 0, maximum: 604800000 },
    filter: { type: "object", additionalProperties: false, properties: {
      body: { ...data, description: "JSON dot paths to exact scalars or lists of accepted scalars." },
      headers: { ...data, description: "Signed header names to exact strings or lists of accepted strings." },
    } },
    eventName, headers: strings, mapping: { type: "object", additionalProperties: { type: "string" } },
    schema: { type: "object", maxProperties: 32,
      additionalProperties: { type: "string", enum: ["string", "number", "boolean", "array", "object"] } },
    match: { type: "object", additionalProperties: false, properties: {
      repo: { type: "string" }, label: { type: "string" }, assignee: { type: "string" }, project: { type: "string" },
      status: { type: "string" }, appId: { type: "string" }, model: { type: "string" },
      changed: { type: "array", maxItems: 32, items: { type: "string" } }, where: data,
    } },
  },
};
const node = {
  ...data, required: ["id", "type", "timeoutMs"],
  description: "script, tool, decision, match, foreach, wait, approval, sub_workflow or agent_turn. For agent_turn use a literal prompt or template with optional vars, costUsd and a selection (worker, role or unassigned and concrete model, profile or ordered group). Legacy target.agent and inline model fields cannot be combined with selection. Use routing_rule_test to preview. Set waitForCompletion:false to return a taskId. Use $setup.key, $input.key, $nodes.id.key and $item in args. Declare node.alias and use $aliases.name.key or typed $aliases.name.key:number in args or vars. agent_turn.setupBindings {template:'promptKey',selector:'selectorKey'} can override template and selector from required or defaulted setup fields with prompt and selector formats. agent_turn.answerSchema maps required answer keys to string/boolean/number/object/array. Read $aliases.name.answer.key. Only reference $aliases.name.taskId when workflow_setup reports availability.tasks. Optional script pin {revision,scope?,version?,sourceHash?} uses script_get SHA-256 revision. Check workflow_setup availability first. Inspect a starter with workflow_get. "
    + "For a data-only model use script slug workflow-model with its builtin pin, inference:'bounded' and args {prompt,data?,selector?,maxTokens?}. For extraction ask for JSON and set answerJsonSchema instead of answerSchema on a completed agent_turn or bounded script. Use validate {path:'input.data',schema} for existing data. Both require type and support nested properties, required, additionalProperties boolean, items, enum and numeric or length bounds. Invalid answers stop the run. "
    + "Use tool notify_operator with args {action:'send',title,body} for a requested notice or get_pull_request with {number} for VCS data. Only these reads support retry {maxAttempts:2..10,backoff:'static'|'linear'|'exponential',delayMs:1..3600000} within the original timeout and step budget. "
    + workflowRetryTools.join(", ") + ". Wait with when:'event', event:'github.issue.opened', filter:{repo:'owner/repo'}. Exact scalar dot paths match the signed payload for this Agent. Consume $nodes.id.payload on ok. Event waits allow only timers, event waits, match, validate and pinned capability-free scripts.",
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
  dreaming_preview: ["Inspect sampled failures, retries, costs, proposed repairs and scan coverage without launching or invoking a model. Requires a Full Access Agent. Use the exact registered projectKey for one project (required for project roles). Use targetProjectKey alone for unassigned work, or neither for this profile.", {
    projectKey: { type: "string", maxLength: 1024 },
    targetProjectKey: { type: "string", maxLength: 1024 },
  }, []],
  automation_savings_summary: ["Read profile automation savings in UTC. Presets model avoided turns. Estimates are separate from measured usage.", {
    days: { type: "integer", enum: [7, 30, 90] },
    baseline: { type: "string", enum: ["smol", "regular", "smart", "ultra"] },
  }, []],
  workflow_upsert: ["Publish the next immutable graph version, beginning at 1. Copy starters under new IDs and slugs.", { graph }, ["graph"]],
  workflow_copy: ["Copy an immutable graph into a new profile definition. Setup and triggers remain private.", {
    slug, version, newSlug: slug, newId: slug,
  }, ["slug", "version", "newSlug", "newId"]],
  workflow_versions: ["List published graph version numbers, newest first.", { slug }, ["slug"]],
  workflow_setup: ["Read schema, revision, trigger availability and effective Agent setup. Supply revision from read for other actions. Preview and validate never write. Patch values by key (null clears), reset clears setup and binding. Bind a primary trigger with {kind:'schedule',schedule:{kind:'interval',every:5,unit:'minutes'},enabled:true,input:{}} or {kind:'turn_completed',turnId,enabled,input} for one local completion. Disable with enabled:false. Use only opaque references, never credentials. "
    + "Use pause_all to pause the primary and additional rules together. Use bind_events with triggers to replace up to 16 additional rules on the same version. Example {kind:'inbound_message',platform:'slack',conversationId:'C',actorId:'U',prefix:'inspect ',enabled:true,input:{},cooldownMs:60000}. Optional connectionId, exact source, first matching prefix wins. Requires enforced message.reply and tools.thread_orchestration. Text events inject declared text, id, platform, conversationId, connectionId and actorId as strings. Only predicates or pinned scripts without capabilities. Additional turn_completed rules require turnId. Check availability and preview with triggers first. "
    + "Use action catalog for typed event fields. Example {kind:'event',eventName:'github.issue.opened',enabled:true,input:{},match:{repo:'org/repo'},mapping:{issue:'number'}}. Webhook rules use eventName webhook, optional schema of required payload dot paths to types, headers for exact signed sender metadata, match.where for dot-path equality, mapping from input names to payload paths. Rows require match.appId. Test with preview, triggers and sample {eventName,payload,headers?}. Event rules only run predicates or pinned capability-free scripts. Pair a local sender separately in desktop. "
    + "Preview then bind {kind:'forge',enabled:true,event:'pr-review',scope:'only',projects:['/repo'],input:{}} as a Full Access Agent. Events: merge-conflict, ci-failure, pr-review, pr-merged. Use exact project paths. One profile default per event (all with [] or except with paths). Only overrides it for listed projects. Forge supplies declared number, prKey, url, headSha, baseRefName, baseSha, project, branch, kind, commentId and continuation inputs. Provide remaining inputs. Bind latestVersion with values to replace priorForge. Stock graphs bind directly, use workflow_copy to edit. "
    + "For imported Git settings, pass preview.legacy.revision as legacyRevision when binding. Replace or reset invalid keys before preview. "
    + "The linked Agent needs the corresponding prompt and routing tool grants. Inspect prompts with prompt_template_list, prompt_template_get and prompt_template_preview. Use routing_rule_list for rules and stockSelectors, then routing_rule_test to preview routing.", {
    slug, version, action: { type: "string", enum: ["read", "catalog", "preview", "validate", "patch", "reset", "bind", "bind_events", "pause_all"] },
    revision: { type: "integer", minimum: 0 }, legacyRevision: { type: "string" }, values: data, binding: data, triggers: { type: "array", maxItems: 16, items: trigger },
    sample: { type: "object", additionalProperties: false, required: ["eventName", "payload"],
      properties: { eventName, payload: data, headers: strings } },
  }, ["slug", "version", "action"]],
  workflow_patch_node: ["Publish one successor against the latest version. Supply node to replace by ID, or changes for an atomic structural edit. Each ID appears once. Replace with node, append with insert, delete with remove:true. Edges replace that ID's outgoing ports. Reroute incoming edges in the same edit.", {
    slug, version, node, changes: { type: "array", minItems: 1, maxItems: 256, items: {
      type: "object", required: ["id"], additionalProperties: false, properties: {
        id: slug, node, insert: node, remove: { type: "boolean" },
        edges: { type: "array", items: { type: "object", required: ["port"], additionalProperties: false,
          properties: { port: slug, to: slug, exit: slug } } },
      },
    } },
  }, ["slug", "version"]],
  workflow_get: ["Read a graph version, default latest.", { slug, version }, ["slug"]],
  workflow_list: ["List available graphs and their latest versions.", {}, []],
  workflow_validate: ["Check a graph without executing or publishing it. The first node is the entry. Wire each port to one node or named exit.", { graph }, ["graph"]],
  workflow_trigger: ["Start a bounded workflow as this Agent. For dreaming, optionally pass input.projectKey to restrict proposals to a registered directory, or input.targetProjectKey for unattributed signals only. Schedule the dreaming script with the same fields. Cost caps apply to reserved costs. Inspect workflow_runs for progress.", { slug, version, input: data,
    setupRevision: { type: "integer", minimum: 0, description: "Refuse if Agent setup changed after preview." } }, ["slug"]],
  workflow_task_start: ["Delegate once per stepId in this Agent turn. Wait through Continue After by default or set waitForCompletion false for a handle. A redirected_to_todo result has no worker. Use a new stepId for new work.", {
    selection: factorySelectionSchema,
    workspaceMode: { type: "string", enum: ["none"],
      description: "Use none for an unassigned child without a workspace. Omit for the usual Git worktree or for an assigned worker." },
    stepId: slug, timeoutMs: { type: "integer", minimum: 1, maximum: 604800000 },
    waitForCompletion: { type: "boolean", default: true }, task: { type: "string", minLength: 1, maxLength: 16384 },
    title: { type: "string" }, backend: { type: "string" }, model: { type: "string" },
    reasoningEffort: { type: "string" }, serviceTier: { type: "string" },
  }, ["stepId", "timeoutMs", "task"]],
  workflow_task_get: ["Read a delegated task's current status, deadline and child turn by taskId. Does not fetch assignments.", { taskId: runId }, ["taskId"]],
  workflow_task_cancel: ["Cancel this Agent's task by taskId and request interruption of its exact turn. Terminal tasks are unchanged.", { taskId: runId }, ["taskId"]],
  workflow_runs: ["List this thread's recent runs. Include runId for up to 100 step checkpoints. Pass the returned beforeSeq with runId for earlier steps. Spend always covers the run. Filter by slug.", { runId, slug, beforeSeq: version,
    baseline: { type: "string", enum: ["smol", "regular", "smart", "ultra"] } }, []],
  workflow_cancel: ["Cancel this thread's active workflow and abort pending work.", { runId }, ["runId"]],
  workflow_retry: ["Start a new attempt using the pinned version and inputs. Default entry reruns a failed or cancelled run from the beginning and may repeat earlier effects. Use failed_step only when workflow_runs shows failedStepRetry. Unsafe effects can prevent retry.", {
    runId, from: { type: "string", enum: ["entry", "failed_step"] },
  }, ["runId"]],
} as const;

export function isWorkflowOperation(name: string): name is Operation {
  return Object.hasOwn(operations, name);
}

export function validateWorkflowRequest(name: Operation, args: WorkflowData) {
  workflowObject(args, Object.keys(operations[name][1]));
  for (const key of operations[name][2]) if (!Object.hasOwn(args, key)) throw new Error("Missing " + key);
  if (name === "workflow_task_start") {
    const selection = args.selection === undefined ? undefined : parseFactorySelection(args.selection, args);
    if (args.workspaceMode !== undefined && (args.workspaceMode !== "none" || factoryAgent(selection?.worker))) {
      throw new Error("Only unassigned tasks can opt out of a workspace.");
    }
  }
  if (name === "workflow_retry" && args.from !== undefined && args.from !== "entry" && args.from !== "failed_step") {
    throw new Error("Invalid workflow retry starting point");
  }
  if (args.runId !== undefined && (typeof args.runId !== "string" || !/^[a-f0-9-]{36}$/.test(args.runId))) {
    throw new Error("Invalid run ID");
  }
}

type Operation = keyof typeof operations;
const readOnly = new Set<Operation>([
  "dreaming_preview", "automation_savings_summary", "workflow_list", "workflow_get", "workflow_versions", "workflow_validate", "workflow_runs", "workflow_task_get",
]);

export function workflowRequiresFullAccess(name: string) {
  return name === "dreaming_preview" || (Object.hasOwn(operations, name) && !readOnly.has(name as Operation));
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
