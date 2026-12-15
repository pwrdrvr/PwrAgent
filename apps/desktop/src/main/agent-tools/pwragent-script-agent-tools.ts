import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { ScriptData } from "@pwragent/shared/scripts";
import { agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition } from "./agent-tool-definition";
import { redactSecretStringValue } from "../util/redact-mcp-tool-args";

const slug = { type: "string", pattern: "^[a-z][a-z0-9-]{0,62}$" };
const data = { type: "object", additionalProperties: true };
const definition = {
  slug,
  source: { type: "string", description: "export default async function(ctx) { ... } with no imports. Return {status:'no_op'} to skip." },
  name: { type: "string" },
  description: { type: "string" },
  inputSchema: data,
  timeoutMs: { type: "integer", minimum: 1, maximum: 120000 },
  capabilities: {
    type: "object", additionalProperties: false,
    properties: {
      tools: { type: "array", items: { type: "string" } },
      kv: { type: "boolean" }, decisions: { type: "boolean" }, agentPrompt: { type: "boolean" },
    },
  },
};

const operations = {
  script_upsert: ["Validate and version a profile script. Use ctx.input, await ctx.tools.NAME(args), ctx.decisions.invoke(id,input), invokeBatch(id,inputs), classify(spec), ctx.kv.get/set/delete and ctx.agent.prompt(spec). Declare each capability.", definition, ["slug", "source"]],
  script_get: ["Read a script manifest and its source.", { slug }, ["slug"]],
  script_list: ["List registered, built-in and workspace script manifests.", {}, []],
  script_delete: ["Remove a writable profile script.", { slug }, ["slug"]],
  script_run: ["Execute a registered script with JSON input and this caller's permissions.", { slug, input: data }, ["slug"]],
  script_test: ["Test inline source or a slug with isolated KV and no live calls. Map tool names and decision IDs (or classify) to JSON stub responses.", {
    ...definition, input: data, mockTools: data, mockDecisions: data, mockPrompt: { type: "string" },
  }, []],
  script_runs: ["List the last 100 execution summaries in this project. Outputs are returned only at execution.", { slug }, ["slug"]],
} as const;

export type ScriptOperation = keyof typeof operations;
export type ScriptHandler = (name: ScriptOperation, args: ScriptData, context: AgentToolCallContext) => Promise<unknown>;

export function scriptTools(handler?: ScriptHandler): AgentToolDefinition[] {
  if (!handler) return [];
  return (Object.keys(operations) as ScriptOperation[]).map((name) => {
    const [description, properties, required] = operations[name];
    return {
      name, namespace: PWRAGENT_TOOL_NAMESPACE, description, deferLoading: true,
      annotations: { readOnlyHint: ["script_get", "script_list", "script_runs", "script_test"].includes(name) },
      inputSchema: { type: "object", properties, required, additionalProperties: false },
      async dispatch(args, context) {
        try {
          return agentToolSuccess(await handler(name, args, context));
        } catch (error) {
          return agentToolFailure({
            code: "invalid_arguments",
            message: error instanceof Error ? redactSecretStringValue(error.message).slice(0, 512) : "Script request failed",
          });
        }
      },
    };
  });
}
