import type {
  AppServerBackendKind,
  ThreadIdentifier,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { DynamicToolCallResponse } from "@pwrdrvr/codex-app-server-protocol/v2";
import type { CallToolResult, Progress, ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

export type AgentToolTransport = "codex_dynamic_tool" | "mcp";

export type AgentToolCallContext = {
  backend: AppServerBackendKind;
  threadId: ThreadIdentifier;
  callId?: string;
  turnId?: string;
  transport: AgentToolTransport;
  /** Owner-selected Forge project. Never copied from script or MCP arguments. */
  scriptProject?: string;
  /** Owner-only selection context, never serialized into guest arguments. */
  scriptRouting?: {
    /** Standalone tasks use handoff predicates even through the script tool bridge. */
    taskOnly?: true;
    recheck?: () => Promise<void>;
    context?: import("@pwragent/shared/turn-routing").TurnRouteContext;
    provenance: string;
    projectKey?: string;
    report: (decision: import("@pwragent/shared/turn-routing").TurnRouteDecision) => void;
  };
  /** Owner-only hook for script calls crossing a connector approval. */
  recheckScriptAccess?: () => Promise<void>;
  /** Trusted origin for in-process script calls. */
  source?: "script";
  signal?: AbortSignal;
  /** Local transport response flush; never supplied by tool arguments. */
  responseFlushed?: Promise<void>;
  /**
   * One line of progress for a long call. MCP sends it as the call's
   * progress message; transports without one ignore it.
   */
  reportProgress?: (message: string) => void;
  /** Relay the managed MCP server's progress values under the caller's token. */
  reportMcpProgress?: (progress: Progress) => void;
};

export type AgentToolCallContentItems = NonNullable<
  DynamicToolCallResponse["contentItems"]
>;

export type AgentToolMcpContentItem = CallToolResult["content"][number];

export type AgentToolDispatchSuccess = {
  ok: true;
  data: unknown;
  contentItems?: AgentToolCallContentItems;
  mcpContentItems?: AgentToolMcpContentItem[];
  mcpResult?: CallToolResult;
};

export type AgentToolDispatchFailure = {
  ok: false;
  code: string;
  message: string;
  data?: unknown;
  contentItems?: AgentToolCallContentItems;
  mcpContentItems?: AgentToolMcpContentItem[];
  mcpResult?: CallToolResult;
};

export type AgentToolDispatchResult =
  | AgentToolDispatchSuccess
  | AgentToolDispatchFailure;

export type AgentToolDefinition<TName extends string = string> = {
  namespace: string;
  name: TName;
  description: string;
  inputSchema: Record<string, unknown>;
  /** MCP hints describe behavior. They do not grant permission. */
  annotations?: ToolAnnotations;
  /**
   * Hidden definitions are callable compatibility facades, but are not
   * advertised to new Agent turns or MCP clients.
   */
  advertise?: boolean;
  /**
   * Omit a dynamic-only tool from the generic MCP server while leaving it
   * advertised to Codex threads created with PwrAgent dynamic tools.
   */
  advertiseMcp?: boolean;
  /** Compatibility declarations with no backing service are unavailable to scripts. */
  scriptAvailable?: boolean;
  deferLoading?: boolean;
  dispatch: (
    args: Record<string, unknown>,
    context: AgentToolCallContext,
  ) => AgentToolDispatchResult | Promise<AgentToolDispatchResult>;
};

export function agentToolSuccess(
  data: unknown,
  options: {
    contentItems?: AgentToolCallContentItems;
    mcpContentItems?: AgentToolMcpContentItem[];
  } = {},
): AgentToolDispatchSuccess {
  return {
    ok: true,
    data,
    contentItems: options.contentItems,
    mcpContentItems: options.mcpContentItems,
  };
}

export function agentToolFailure(params: {
  code: string;
  message: string;
  data?: unknown;
  contentItems?: AgentToolCallContentItems;
  mcpContentItems?: AgentToolMcpContentItem[];
}): AgentToolDispatchFailure {
  return {
    ok: false,
    code: params.code,
    message: params.message,
    data: params.data,
    contentItems: params.contentItems,
    mcpContentItems: params.mcpContentItems,
  };
}
