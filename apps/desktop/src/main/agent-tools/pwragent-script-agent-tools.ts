import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { ScriptData } from "@pwragent/shared/scripts";
import { SCRIPT_SCHEMA_REVISION_PATTERN } from "@pwragent/shared/script-tools";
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
  services: {
    type: "object", additionalProperties: false, required: ["actions"],
    description: "Declare owner-only actions. Opt into mcp, workflow or api per action. Omit top-level inputSchema. Return {value} or {value,state} for object methods.",
    properties: {
      objectVersion: { type: "integer", minimum: 1 },
      actions: {
        type: "array", minItems: 1, maxItems: 32,
        items: {
          type: "object", additionalProperties: false, required: ["name", "inputSchema", "outputSchema"],
          properties: {
            name: { type: "string" }, description: { type: "string" }, inputSchema: data, outputSchema: data,
            expose: { type: "array", items: { type: "string", enum: ["mcp", "workflow", "api"] } },
          },
        },
      },
    },
  },
  timeoutMs: { type: "integer", minimum: 1, maximum: 120000 },
  capabilities: {
    type: "object", additionalProperties: false,
    properties: {
      tools: { type: "array", items: { type: "string" } },
      connectorGrants: {
        type: "array", maxItems: 64,
        description: "Pin each connected tool using scriptSchemaRevision from search_mcp_tools as schemaRevision here and in the call. Also declare call_mcp_tool and mcp__<connectionId>__<toolName> in tools.",
        items: {
          type: "object", additionalProperties: false, required: ["connectionId", "toolName", "schemaRevision"],
          properties: {
            connectionId: { type: "string", minLength: 1, maxLength: 256 },
            toolName: { type: "string", minLength: 1, maxLength: 256 },
            schemaRevision: { type: "string", pattern: SCRIPT_SCHEMA_REVISION_PATTERN.source },
          },
        },
      },
      scripts: { type: "boolean", description: "Run a pinned nested script within this script's capabilities." },
      kv: { type: "boolean" }, decisions: { type: "boolean" }, agentPrompt: { type: "boolean" },
    },
  },
};

const writable = { type: "string", enum: ["agent", "profile"], description: "Defaults to private agent. Profile writes require Full Access." };
const legacyTarget = {
  ...writable,
  description: "Use agent for private scripts. Omission retains the original profile operation and requires Full Access.",
};
const scope = { type: "string", enum: ["agent", "profile", "builtin", "repository"] };
const version = { type: "integer", minimum: 1 };
const expectedVersion = { type: "integer", minimum: 0, description: "Compare active version. Use 0 for no active publication." };
const digest = { type: "string", pattern: "^[a-f0-9]{64}$" };
const selection = { slug, scope, version, revision: digest, sourceHash: digest };

const operations = {
  script_upsert: ["Validate and publish a version. Use ctx.input, await ctx.tools.NAME(args), ctx.decisions.invoke(id,input), invokeBatch(id,inputs), classify(spec), ctx.kv.get/set/delete and ctx.agent.prompt(spec). Declare each capability.", {
    ...definition, scope: legacyTarget, expectedVersion,
  }, ["slug", "source"]],
  script_get: ["Read verified source and metadata. Pin by version or manifest revision. Specify scope for ambiguous slugs.", selection, ["slug"]],
  script_list: ["List up to 100 slugs and their scoped manifests. Pass the last slug as after to continue.", { scope, after: slug }, []],
  script_copy: ["Copy a verified script to a new writable slug.", { ...selection, targetSlug: slug, targetScope: writable }, ["slug", "targetSlug"]],
  script_history: ["Inspect up to 50 published versions newest first, including retired versions.", {
    slug, scope: writable, beforeVersion: version,
  }, ["slug"]],
  script_restore: ["Republish a verified historical version as a new head.", {
    ...selection, scope: writable, expectedVersion,
  }, ["slug", "version"]],
  script_delete: ["Retire a writable script and retain revision history.", { slug, scope: legacyTarget, expectedVersion }, ["slug"]],
  script_action_list: ["Discover the current MCP actions and schemas of one scoped script.", {
    slug, scope: writable,
  }, ["slug", "scope"]],
  script_action_call: ["Call an exposed action at its exact active revision. Supply key for durable methods.", {
    slug, scope: writable, revision: digest, action: { type: "string" }, key: { type: "string" }, args: data,
  }, ["slug", "scope", "revision", "action", "args"]],
  script_run: ["Execute a verified script with JSON input and current caller permissions.", { ...selection, input: data }, ["slug"]],
  script_test: ["Test inline source or a registered revision with isolated KV and no live calls. Map tool names and decision IDs (or classify) to JSON stub responses.", {
    ...definition, ...selection, input: data, mockTools: data, mockDecisions: data, mockPrompt: { type: "string" },
  }, []],
  script_runs: ["List the last 100 execution summaries in this project. Outputs are returned only at execution.", { slug, scope }, ["slug"]],
} as const;

export type ScriptOperation = keyof typeof operations;
export type ScriptHandler = (name: ScriptOperation, args: ScriptData, context: AgentToolCallContext) => Promise<unknown>;

export function scriptTools(handler?: ScriptHandler): AgentToolDefinition[] {
  if (!handler) return [];
  return (Object.keys(operations) as ScriptOperation[]).map((name) => {
    const [description, properties, required] = operations[name];
    return {
      name, namespace: PWRAGENT_TOOL_NAMESPACE, description, deferLoading: true,
      annotations: { readOnlyHint: ["script_get", "script_list", "script_history", "script_runs", "script_test", "script_action_list"].includes(name) },
      inputSchema: { type: "object", properties, required, additionalProperties: false },
      async dispatch(args, context) {
        try {
          if (Object.keys(args).some((key) => !Object.hasOwn(properties, key))) {
            throw new Error("Unknown script argument");
          }
          // Persisted tool declarations only know profile upsert and delete.
          // Normalize at the transport boundary before checking owner policy.
          const legacy = (name === "script_upsert" || name === "script_delete") && args.scope === undefined;
          return agentToolSuccess(await handler(name, legacy ? { ...args, scope: "profile" } : args, context));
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
