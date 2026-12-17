import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { agentToolFailure, agentToolSuccess, type AgentToolCallContext, type AgentToolDefinition } from "./agent-tool-definition";

export type ScriptSdkHandler = (context: AgentToolCallContext, names?: string[]) => Promise<unknown>;

export function scriptSdkTool(inspect: ScriptSdkHandler): AgentToolDefinition {
  const tool = { type: "string", minLength: 1, maxLength: 96 };
  return {
    name: "script_sdk", namespace: PWRAGENT_TOOL_NAMESPACE, deferLoading: true,
    description: "List this caller's script operations. Pass tool for its live schema, grant and output, or tools for standalone TypeScript definitions. Discovery grants no access. Declare capabilities with script_upsert and supply mocks to script_test.",
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: "object", additionalProperties: false,
      properties: { tool, tools: { type: "array", minItems: 1, maxItems: 16, uniqueItems: true, items: tool } },
      not: { required: ["tool", "tools"] },
    },
    async dispatch(args, context) {
      const names = args.tool === undefined ? args.tools : [args.tool];
      if (Object.keys(args).some(key => key !== "tool" && key !== "tools")
        || (args.tool !== undefined && args.tools !== undefined)
        || (names !== undefined && (!Array.isArray(names) || !names.length || names.length > 16
          || new Set(names).size !== names.length
          || names.some(name => typeof name !== "string" || !name.length || name.length > 96)))) {
        return agentToolFailure({ code: "invalid_arguments", message: "Supply one tool or up to 16 distinct tools." });
      }
      try {
        return agentToolSuccess(await inspect(context, names));
      } catch {
        return agentToolFailure({ code: "unavailable", message: "Script catalog unavailable." });
      }
    },
  };
}
