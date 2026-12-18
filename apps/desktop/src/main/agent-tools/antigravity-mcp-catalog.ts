import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import type { AgentMcpTool } from "./agent-tool-router";
import { GET_CURRENT_TURN_INPUT_SOURCE } from "./current-turn-input-source-tool";
import { PWRAGENT_TOOL_SEARCH, PWRAGENT_TOOL_SEARCH_INPUT_SCHEMA } from "./pwragent-tool-search";

export const CALL_PWRAGENT_TOOL = "call_pwragent_tool";
export const ANTIGRAVITY_CALL_PWRAGENT_TOOL = `mcp_${PWRAGENT_TOOL_NAMESPACE}_${CALL_PWRAGENT_TOOL}`;

export function readPwrAgentCallTarget(input: unknown): { name: string; args: Record<string, unknown> } | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const { toolName, arguments: args } = input as Record<string, unknown>;
  if (typeof toolName !== "string" || !/^[a-z][a-z0-9_]*$/u.test(toolName)
    || !args || typeof args !== "object" || Array.isArray(args)) return undefined;
  return { name: toolName, args: args as Record<string, unknown> };
}

// Antigravity can cache a large catalog but omit its tools from model turns.
// Keep Agent memory and the managed MCP gateway directly visible.
export const ACP_GATEWAY_DIRECT_MCP_TOOLS: ReadonlySet<string> = new Set([
  "agent_memory",
  "call_mcp_tool",
  GET_CURRENT_TURN_INPUT_SOURCE,
  "read_token_miser_output",
  "search_mcp_tools",
  "search_token_miser_output",
]);

/**
 * Antigravity natively lazy-loads MCP tool schemas on demand, so exposing the
 * hottest everyday PwrAgent tools directly avoids unnecessary double-deferral
 * (`tool_search` + `call_pwragent_tool`) while staying inside the 16 KiB
 * bootstrap catalog ceiling. Gemini CLI and Kimi Code eagerly inline every
 * listed tool schema on every turn, so they keep the smaller shared set above.
 */
export const ANTIGRAVITY_HOT_DIRECT_MCP_TOOLS: ReadonlySet<string> = new Set([
  "add_todo",
  "file_outline",
  "get_thread_status",
  "manage_thread_dependencies",
  "read_thread",
  "search_threads",
  "send_message_to_thread",
  "watch_thread_pull_request",
]);

export const ACP_MCP_TOOL_DISCOVERY_INSTRUCTIONS =
  "For other PwrAgent actions, use tool_search for the exact schema and invoke it with call_pwragent_tool.";
export const ACP_MCP_CONNECTION_INSTRUCTIONS =
  "For selected managed MCP connections, use search_mcp_tools to discover tools and routes to resources, skills, and prompts. Invoke upstream tools with call_mcp_tool.";

export const ACP_MCP_TOOL_DISCOVERY: readonly AgentMcpTool[] = [
  {
    name: PWRAGENT_TOOL_SEARCH,
    description: "Find PwrAgent tools by action or exact name, including code reviews, to-dos, Federation, thread management, and pull requests. Returns input schemas for call_pwragent_tool. For external connections such as Linear, use search_mcp_tools.",
    inputSchema: PWRAGENT_TOOL_SEARCH_INPUT_SCHEMA,
    annotations: { readOnlyHint: true },
  },
  {
    name: CALL_PWRAGENT_TOOL,
    description: "Run a PwrAgent tool by the exact name from tool_search. Pass an arguments object matching its returned input schema.",
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["toolName", "arguments"],
      properties: {
        toolName: { type: "string" },
        arguments: { type: "object", additionalProperties: true },
      },
    },
  },
];
