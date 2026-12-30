import type { AppServerMcpElicitationRequestNotification } from "./contracts/normalized-app-server";

// MCP action "cancel" answers the elicitation. The provider can keep running.
export const MCP_CANCEL_REQUEST_LABEL = "Cancel request";

/**
 * What an `mcpServer/elicitation/request` is for. The method carries four
 * different things, and each surface must name them the same way:
 *
 * - `tool-approval`: an empty form a host (Codex, the PwrAgent gateway, or
 *   the browser tool) sends as permission to run a tool. Not a request for
 *   data, and the only kind that may offer a remembered grant.
 * - `confirmation`: an empty form from an MCP server, such as "Confirm the
 *   refund?".
 * - `form`: an MCP server asks for field values.
 * - `agent-question`: a coding agent asks the operator questions over ACP
 *   elicitation, such as Antigravity's ask_question. The ACP client marks it,
 *   so an MCP server's form is never labelled as the agent's question.
 * - `url`: an MCP server asks the operator to open a page outside PwrAgent.
 */
export type McpElicitationPurpose = "tool-approval" | "confirmation" | "form" | "agent-question" | "url";

/** `_meta` key the ACP client sets on an elicitation the agent itself sent. */
export const ACP_AGENT_ELICITATION_META_KEY = "pwragent_acp_agent_elicitation";

type PurposeInput = Pick<
  AppServerMcpElicitationRequestNotification["params"],
  "serverName" | "_meta" | "requestedSchema"
> & {
  mode: string;
};

/** Normalize Codex's `openai/form` and `openaiForm` mode aliases to `"form"`. */
export function normalizeMcpElicitationMode(mode: unknown): "form" | "url" | undefined {
  if (mode === "url") {
    return "url";
  }
  if (mode === "form" || mode === "openai/form" || mode === "openaiForm") {
    return "form";
  }
  return undefined;
}

export function mcpElicitationPurpose(params: PurposeInput): McpElicitationPurpose {
  if (normalizeMcpElicitationMode(params.mode) === "url") {
    return "url";
  }
  const properties = params.requestedSchema?.properties;
  const empty = !properties || typeof properties !== "object" || Object.keys(properties).length === 0;
  if (!empty) {
    return params._meta?.[ACP_AGENT_ELICITATION_META_KEY] === true ? "agent-question" : "form";
  }
  return isMcpToolApprovalMeta(params.serverName, params._meta) ? "tool-approval" : "confirmation";
}

function isMcpToolApprovalMeta(serverName: string, meta: Record<string, unknown> | null | undefined): boolean {
  return meta?.codex_approval_kind === "mcp_tool_call"
    || meta?.pwragent_approval_kind === "mcp_tool_call"
    || (serverName === "cua_repl" && meta?.connector_id === "computer-use")
    || ((serverName === "browser" || serverName === "browser-use")
      && typeof meta?.origin === "string" && meta.origin.trim().length > 0);
}

type ElicitationIdentity = {
  serverName?: unknown;
  elicitationId?: unknown;
  requestId?: unknown;
};

/** A server owns its URL elicitation IDs. Older unscoped notifications also use the request ID. */
export function matchesMcpElicitationCompletion(pending: ElicitationIdentity, complete: ElicitationIdentity): boolean {
  const sameElicitation = typeof complete.elicitationId === "string" && pending.elicitationId === complete.elicitationId;
  if (complete.serverName !== undefined) return pending.serverName === complete.serverName && sameElicitation;
  return sameElicitation || (typeof complete.requestId === "string" && pending.requestId === complete.requestId);
}
