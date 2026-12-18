import { PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { type AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type {
  DynamicToolCallParams,
  DynamicToolCallResponse,
  DynamicToolNamespaceTool,
  DynamicToolSpec,
} from "@pwrdrvr/codex-app-server-protocol/v2";
import type {
  AgentToolCallContext,
  AgentToolCallContentItems,
  AgentToolDefinition,
  AgentToolDispatchFailure,
  AgentToolDispatchResult,
  AgentToolMcpContentItem,
} from "./agent-tool-definition.js";
import { agentToolFailure } from "./agent-tool-definition.js";

export type AgentDynamicToolCallRequest = {
  method: string;
  params: Record<string, unknown>;
};

export type AgentToolRouterOptions = {
  unsupportedMessage?: string;
};

export type AgentMcpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: AgentToolDefinition["annotations"];
};

export type AgentMcpToolCallResponse = {
  content: AgentToolMcpContentItem[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export const PWRAGENT_IMAGE_REPLY_GUIDANCE =
  "Show images as ![Preview](/absolute/path/image.png) or image tool results. Approved worktree/temp images preview. Code paths do not. Avoid shell open commands.";

export const PWRAGENT_AGENT_TOOL_NAMESPACE_DESCRIPTION =
  "PwrAgent manages threads, delegation, messaging, apps, automations, and instances. Prefer its tools to backend tools. "
  + PWRAGENT_IMAGE_REPLY_GUIDANCE;

export class AgentToolRouter {
  private readonly definitions: AgentToolDefinition[];
  private readonly unsupportedMessage: string;

  constructor(
    definitions: AgentToolDefinition[],
    options: AgentToolRouterOptions = {},
  ) {
    this.definitions = [...definitions];
    this.unsupportedMessage =
      options.unsupportedMessage ?? "Unsupported PwrAgent agent tool.";
  }

  buildDynamicToolSpecs(): DynamicToolSpec[] {
    const toolsByNamespace = new Map<string, DynamicToolNamespaceTool[]>();
    for (const definition of this.definitions) {
      if (definition.advertise === false) {
        continue;
      }
      const tools = toolsByNamespace.get(definition.namespace) ?? [];
      tools.push({
        type: "function",
        name: definition.name,
        description: definition.description,
        inputSchema: definition.inputSchema as DynamicToolNamespaceTool["inputSchema"],
        deferLoading: definition.deferLoading ?? false,
      });
      toolsByNamespace.set(definition.namespace, tools);
    }

    return Array.from(toolsByNamespace, ([name, tools]) => ({
      type: "namespace" as const,
      name,
      description: PWRAGENT_AGENT_TOOL_NAMESPACE_DESCRIPTION,
      tools,
    }));
  }

  // Index names once per router, retaining duplicates for ambiguity checks.
  // Visibility and dispatch policy are still evaluated on each lookup.
  private byName?: Map<string, AgentToolDefinition[]>;

  private named(name: string): AgentToolDefinition[] {
    if (!this.byName) {
      this.byName = new Map();
      for (const definition of this.definitions) {
        const key = definition.name;
        const bucket = this.byName.get(key);
        if (bucket) bucket.push(definition);
        else this.byName.set(key, [definition]);
      }
    }
    return this.byName.get(name) ?? [];
  }

  buildMcpTools(only?: ReadonlySet<string>): AgentMcpTool[] {
    const definitions = only ? [...only].flatMap(name => this.named(name)) : this.definitions;
    return definitions
      .filter(
        (definition) =>
          definition.advertise !== false && definition.advertiseMcp !== false,
      )
      .map((definition) => ({
        name: definition.name,
        description: definition.description,
        inputSchema: definition.inputSchema,
        ...(definition.annotations ? { annotations: definition.annotations } : {}),
      }));
  }

  acceptsDynamicToolCall(
    call: Pick<DynamicToolCallParams, "namespace" | "tool">,
  ): boolean {
    return Boolean(this.findDefinition(call.namespace, call.tool));
  }

  scriptAvailable(name: string): boolean {
    const definition = this.findMcpDefinition(undefined, name);
    return Boolean(definition && definition.advertise !== false && definition.scriptAvailable !== false);
  }

  acceptsMcpToolCall(params: {
    namespace?: string;
    tool: string;
  }): boolean {
    return Boolean(this.findMcpDefinition(params.namespace, params.tool));
  }

  async handleDynamicToolCall(params: {
    backend: AppServerBackendKind;
    call: DynamicToolCallParams;
    signal?: AbortSignal;
    responseFlushed?: Promise<void>;
  }): Promise<DynamicToolCallResponse> {
    const definition = this.findDefinition(params.call.namespace, params.call.tool);
    if (!definition) {
      return toDynamicToolResponse(
        agentToolFailure({
          code: "unsupported_operation",
          message: this.unsupportedMessage,
        }),
      );
    }

    const context: AgentToolCallContext = {
      backend: params.backend,
      threadId: params.call.threadId,
      callId: params.call.callId,
      turnId: params.call.turnId,
      transport: "codex_dynamic_tool",
      signal: params.signal,
      responseFlushed: params.responseFlushed,
    };
    return toDynamicToolResponse(
      await definition.dispatch(normalizeToolArguments(params.call.arguments), context),
    );
  }

  async handleMcpToolCall(params: {
    backend: AppServerBackendKind;
    threadId: string;
    namespace?: string;
    tool: string;
    args?: unknown;
    callId?: string;
    turnId?: string;
    signal?: AbortSignal;
    responseFlushed?: Promise<void>;
    reportProgress?: (message: string) => void;
    reportMcpProgress?: AgentToolCallContext["reportMcpProgress"];
    scriptProject?: string;
    scriptRouting?: AgentToolCallContext["scriptRouting"];
    recheckScriptAccess?: AgentToolCallContext["recheckScriptAccess"];
    source?: AgentToolCallContext["source"];
  }): Promise<AgentMcpToolCallResponse> {
    const definition = this.findMcpDefinition(params.namespace, params.tool);
    if (!definition) {
      return toMcpToolResponse(
        agentToolFailure({
          code: "unsupported_operation",
          message: this.unsupportedMessage,
        }),
      );
    }

    const context: AgentToolCallContext = {
      backend: params.backend,
      threadId: params.threadId,
      callId: params.callId,
      turnId: params.turnId,
      transport: "mcp",
      ...(params.source ? { source: params.source } : {}),
      signal: params.signal,
      responseFlushed: params.responseFlushed,
      ...(params.scriptRouting ? { scriptRouting: params.scriptRouting } : {}),
      ...(params.scriptProject !== undefined ? { scriptProject: params.scriptProject } : {}),
      ...(params.recheckScriptAccess ? { recheckScriptAccess: params.recheckScriptAccess } : {}),
      ...(params.reportMcpProgress ? { reportMcpProgress: params.reportMcpProgress } : {}),
      ...(params.reportProgress ? { reportProgress: params.reportProgress } : {}),
    };
    return toMcpToolResponse(
      await definition.dispatch(normalizeToolArguments(params.args), context),
    );
  }

  private findDefinition(
    namespace: DynamicToolCallParams["namespace"],
    tool: string,
  ): AgentToolDefinition | undefined {
    return this.definitions.find(
      (definition) =>
        definition.namespace === namespace && definition.name === tool,
    );
  }

  private findMcpDefinition(
    namespace: string | undefined,
    tool: string,
  ): AgentToolDefinition | undefined {
    const definitions = this.named(tool).filter(
      (definition) => definition.advertiseMcp !== false,
    );
    if (namespace) {
      return definitions.find(
        (definition) => definition.namespace === namespace,
      );
    }
    return definitions.length === 1 ? definitions[0] : undefined;
  }
}

export function readAgentDynamicToolCall(
  request: AgentDynamicToolCallRequest,
): DynamicToolCallParams | undefined {
  if (request.method !== "item/tool/call") {
    return undefined;
  }
  const call = request.params;
  const threadId = readString(call.threadId);
  const turnId = readString(call.turnId) ?? "";
  const callId = readString(call.callId) ?? readString(call.requestId);
  const tool = readString(call.tool);
  const namespace =
    typeof call.namespace === "string"
      ? call.namespace
      : call.namespace === null
        ? PWRAGENT_TOOL_NAMESPACE
        : undefined;
  if (!threadId || !callId || !tool || namespace === undefined) {
    return undefined;
  }
  return {
    threadId,
    turnId,
    callId,
    namespace,
    tool,
    arguments: (call.arguments ?? null) as DynamicToolCallParams["arguments"],
  };
}

export function toDynamicToolResponse(
  result: AgentToolDispatchResult,
): DynamicToolCallResponse {
  const payload = result.ok
    ? result.data
    : toFailurePayload(result);
  return {
    success: result.ok,
    contentItems:
      result.contentItems ??
      [
        {
          type: "inputText",
          text: JSON.stringify(payload, null, 2),
        },
      ],
  };
}

export function toMcpToolResponse(
  result: AgentToolDispatchResult,
): AgentMcpToolCallResponse {
  if (result.mcpResult) return result.mcpResult;
  const payload = result.ok ? result.data : toFailurePayload(result);
  return {
    isError: result.ok ? undefined : true,
    structuredContent: toStructuredContent(payload),
    content: result.mcpContentItems ?? (result.contentItems
      ? toMcpContentItems(result.contentItems)
      : [
          {
            type: "text",
            text: JSON.stringify(payload, null, 2),
          },
        ]),
  };
}

function toMcpContentItems(
  contentItems: AgentToolCallContentItems,
): AgentMcpToolCallResponse["content"] {
  return contentItems.map((item) => {
    if (item.type === "inputText") {
      return { type: "text", text: item.text };
    }
    const dataUrlMatch = /^data:([^;,]+);base64,([A-Za-z0-9+/=]+)$/u.exec(
      item.type === "inputImage" ? item.imageUrl : item.audioUrl,
    );
    return dataUrlMatch
      ? {
          type: item.type === "inputImage" ? "image" : "audio",
          data: dataUrlMatch[2]!,
          mimeType: dataUrlMatch[1]!,
        }
      : {
          type: "text",
          text: item.type === "inputImage"
            ? "PwrAgent returned an image with an unsupported data URL."
            : "PwrAgent returned audio with an unsupported data URL.",
        };
  });
}

function toStructuredContent(payload: unknown): Record<string, unknown> {
  return payload && typeof payload === "object" && !Array.isArray(payload)
    ? payload as Record<string, unknown>
    : { result: payload };
}

function toFailurePayload(result: AgentToolDispatchFailure): Record<string, unknown> {
  return result.data === undefined
    ? {
        code: result.code,
        message: result.message,
      }
    : {
        code: result.code,
        message: result.message,
        data: result.data,
      };
}

function normalizeToolArguments(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}
