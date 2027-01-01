import { scriptDeclared, scriptOperationAllowed, scriptOperationSupported, type ScriptPolicy } from "../scripts/script-access";
import { FORGE_READ_OPERATIONS } from "../pr-status/forge-tool-contract";
import { FORGE_PR_TOOL_OPERATIONS } from "../pr-status/forge-pr-tool-contract";
import { describeScriptSdk } from "../scripts/script-sdk";
import { WorkflowReadFailed, workflowRetryTools } from "@pwragent/shared/workflow-graph";
import { ScriptToolError } from "@pwragent/shared/script-tools";
import { scriptDecisionSchema, validateScriptArguments } from "../scripts/script-tool-schema";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import { EMBEDDINGS_EMBED_TOOL } from "@pwragent/shared/embeddings";
import { usesManagedAcpConnectionGateway } from "../acp/acp-agent-capabilities";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createResponseFlush } from "../util/response-flush";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as NodeHttpServer,
  type ServerResponse,
} from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type {
  CallToolRequest,
  JSONRPCMessage,
  Progress,
  RequestId,
} from "@modelcontextprotocol/sdk/types.js";
import { PWRAGENT_MCP_HTTP_MAX_REQUEST_BYTES, PWRAGENT_TOOL_NAMESPACE } from "@pwragent/shared/contracts/agent-tools";
import { FEDERATION_THREAD_PLACEMENT_TOOLS } from "@pwragent/shared/contracts/federation-tools";
import { type AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { getMainLogger } from "../log.js";
import { lazyModule } from "../lazy-module.js";
import { prepareJsonSchemaValidator } from "../mcp-connections/mcp-gateway-catalog.js";
import { loadedMcpTypes, mcpServer as mcpServerSdk, mcpServerStreamableHttp, mcpTypes } from "../mcp-connections/mcp-sdk.js";
import {
  AGENT_MCP_SERVER_INFO, MCP_IDEMPOTENCY_KEY, MODERN_MCP_VERSION,
  agentMcpResult, checkAgentMcpRequest, missingMetadata, resolveMcpRetryKey, usesModernMcp, type AgentMcpRequest,
} from "./agent-tool-mcp-modern.js";
import { McpStdioFrameReader } from "../mcp-connections/mcp-stdio-frames.js";
import { CodexAgentToolIpc, type CodexAgentToolStdioConfig, type OwnedCodexProcess } from "./codex-agent-tool-ipc.js";
import type { ResolvedAgentToolCatalog } from "./agent-tool-catalog-registry.js";
import { agentToolFailure } from "./agent-tool-definition.js";
import { RESOURCE_CHECKOUT_TOOL_NAMES } from "./pwragent-resource-checkout-agent-tools.js";
import {
  ACP_GATEWAY_DIRECT_MCP_TOOLS,
  ACP_MCP_CONNECTION_INSTRUCTIONS,
  ACP_MCP_TOOL_DISCOVERY,
  ACP_MCP_TOOL_DISCOVERY_INSTRUCTIONS,
  ANTIGRAVITY_HOT_DIRECT_MCP_TOOLS,
  CALL_PWRAGENT_TOOL,
  readPwrAgentCallTarget,
} from "./antigravity-mcp-catalog.js";
import { agentToolPermissionDeniedMessage } from "./app-management-authorization.js";
import {
  PWRAGENT_AGENT_TOOL_NAMESPACE_DESCRIPTION,
  toMcpToolResponse,
  type AgentMcpTool,
  type AgentMcpToolCallResponse,
} from "./agent-tool-router.js";
import {
  buildPwrAgentSkillListing,
  loadsPwrAgentSkillsNatively,
  PWRAGENT_NATIVE_SKILLS_LINE,
  PWRAGENT_SKILLS_EXTENSION,
  PWRAGENT_WORKFLOW_SKILLS,
  type PwrAgentSkillDelivery,
} from "./pwragent-workflow-skills.js";
import {
  buildPwrAgentCapabilityOrientation,
  CAPABILITY_PROMPT_TOOLS,
  forgeInstruction,
  CREATE_JOB_MONITOR,
  HANDOFF_TASK,
  FILE_OUTLINE,
  ORIENTED_PWRAGENT_TOOLS,
  SETUP_DISCOVER,
  READ_TOOL_GUIDE,
} from "./pwragent-capability-orientation.js";
import {
  PWRAGENT_TOOL_SEARCH,
  compactSearchDescription,
  compactSearchSchema,
  searchPwrAgentMcpTools,
} from "./pwragent-tool-search.js";

// The SDK's built-in request union lacks discovery and the skills extension.
// The SDK loads with the first request, not with the owner.
const agentRequestSchemas = lazyModule(async () => {
  const [{ RequestSchema }, { z }] = await Promise.all([mcpTypes.load(), import("zod")]);
  return {
    DiscoverRequestSchema: RequestSchema.extend({ method: z.literal("server/discover") }),
    ListSkillsRequestSchema: RequestSchema.extend({
      method: z.literal("skills/list"),
    }),
    GetSkillRequestSchema: RequestSchema.extend({
      method: z.literal("skills/get"),
    }),
  };
});

export function buildPwrAgentMcpInstructions(toolNames: readonly string[], oriented = false): string {
  const has = (name: string) => toolNames.includes(name);
  const forge = !oriented && forgeInstruction(has);
  return PWRAGENT_AGENT_TOOL_NAMESPACE_DESCRIPTION
    + (forge ? ` ${forge}` : "")
    + (has("watch_thread_pull_request")
      ? " Own PR CI/merge: follow prAutomation.guidance and use watch_thread_pull_request."
      : "")
    + (has("list_stacks") ? " For stacked PRs, check list_stacks before merging; create_pull_request auto-stacks GitHub PRs targeting an open PR branch." : "")
    + (has("plan_stack_operation") ? " Use plan_stack_operation to forecast local stack changes before applying them." : "")
    + (has("manage_thread_dependencies")
      ? " Use manage_thread_dependencies for prerequisites, ci_run for standalone CI, and local_file for watcher markers."
      : "")
    + (has("schedule_follow_up")
      ? " Timed waits: schedule_follow_up."
      : "")
    + (!oriented && has(CREATE_JOB_MONITOR)
      ? " Explicit Job Monitor or no built-in wait: create_monitor_delegation."
      : "")
    + (has("watch_thread_pull_request") || has("manage_thread_dependencies") || has("create_monitor_delegation")
      ? " Register the wait and end the turn."
      : "")
    + (has("read_tool_guide")
      ? (oriented
        ? " For durable wait guidance, use resources/read for skill://waiting-on-work/SKILL.md."
        : " Read read_tool_guide or use resources/read for skill://waiting-on-work/SKILL.md and skill://tool-guide/SKILL.md.")
      : "");
}

type CallToolExtra = { requestId: RequestId; signal: AbortSignal; responseFlushed?: Promise<void> };

const LOOPBACK_HOST = "127.0.0.1";
const MCP_PATH = "/mcp";
const SCOPED_MCP_PATH = "/mcp/session";
const MCP_SESSION_HEADER = "Mcp-Session-Id";
const JOB_MONITOR_CATALOG_SCOPE = "jobMonitorCatalog";
// These tools key mutation admission or receipts by the internal call ID.
const MCP_TOOLS_REQUIRING_RECEIPT = new Set([
  "create_instance_thread",
  "handoff_task",
  "move_thread_workspace",
  "research_assign",
  "research_start",
  "research_update",
  "start_review",
]);

// Code Mode exposes a single arguments object. Keep this alternative to
// request metadata out of the shared domain schemas and legacy sessions.
function withMcpReceiptKey(tool: AgentMcpTool): AgentMcpTool {
  if (!MCP_TOOLS_REQUIRING_RECEIPT.has(tool.name)) return tool;
  return {
    ...tool,
    inputSchema: {
      ...tool.inputSchema,
      properties: {
        ...tool.inputSchema.properties as Record<string, unknown>,
        idempotencyKey: {
          type: "string", minLength: 1, maxLength: 256, pattern: "\\S",
          description: "Optional unique nonblank key per operation for retry deduplication. Reuse it only for retries with the same arguments in this turn.",
        },
      },
    },
  };
}

/**
 * How often a running tool call reports progress.
 *
 * A tool call is answered as an SSE stream whose headers are sent at once.
 * Claude Code 2.1.310 aborts a POST whose response headers have not arrived
 * after 60 seconds, so a JSON response limited every call to 60 seconds.
 * Once the headers arrive, it aborts a call only after 300 seconds with no
 * response and no progress notification (CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT),
 * then after `MCP_TOOL_TIMEOUT` (about 27.8 hours by default). A progress
 * notification at this interval keeps a call that waits for the operator,
 * a renderer or long work open until it finishes.
 */
export const AGENT_TOOL_MCP_PROGRESS_INTERVAL_MS = 30_000;
/** A tool's own progress lines go out at most this often; the heartbeat repeats the latest. */
export const AGENT_TOOL_MCP_REPORTED_PROGRESS_MIN_GAP_MS = 2_000;
const AGENT_TOOL_MCP_DEFAULT_PROGRESS_MESSAGE = "PwrAgent is still working on this call.";
const agentToolMcpLog = getMainLogger("pwragent:agent-tool-mcp");

export type AgentToolMcpClientContext = {
  backend: AppServerBackendKind;
  threadId?: string;
  /** A saved Codex messaging Agent whose native catalog cannot be refreshed. */
  federationPlacementOnly?: true;
  /** Supplemental tools for an ordinary Codex thread with frozen native declarations. */
  checkoutBridge?: "checkouts" | "checkouts_and_placement";
  /** Stdio has a restricted catalog. The managed gateway includes selected connections. */
  stdioFallback?: boolean | "managed-connections";
  managedReview?: boolean;
  /** The monitor gets lifecycle calls even when it starts over restricted stdio. */
  taskMonitor?: true;
  observeJobMonitorCatalog?: boolean;
  sessionRegistration?: boolean;
  tokenMiserEnabled?: boolean;
};

export type ResolvedAgentToolMcpCallContext = {
  backend: AppServerBackendKind;
  threadId: string;
  turnId: string;
};

export type AgentToolHttpMcpServerConfig = {
  name: string;
  type: "http";
  url: string;
  headers: Array<{
    name: string;
    value: string;
  }>;
};

export type AgentToolMcpRegistration = AgentToolRegistration & { server: AgentToolHttpMcpServerConfig };
export type CodexAgentToolMcpRegistration = AgentToolRegistration & { server: CodexAgentToolStdioConfig };
export type OwnedAgentToolMcpRegistration = AgentToolRegistration & {
  server: CodexAgentToolStdioConfig & { name: string; type: "stdio" };
  revoke: () => void;
};

type AgentToolRegistration = {
  bindThread: (threadId: string) => void;
  revokeUnbound?: () => void;
  releaseSessionRegistration?: () => void;
  readListedJobMonitorCreation?: () => boolean | undefined;
  readListedCheckoutTools?: () => readonly string[] | undefined;
  /** The live tool description. Use catalog scope for a deferred invocation's target. */
  readTool?: (name: string, scope?: "listed" | "catalog") => Promise<AgentMcpTool | undefined>;
  /**
   * `skillDelivery` reports how the harness actually received the bundled
   * skills; without it the backend's usual delivery is assumed.
   */
  readCapabilityOrientation?: (options?: { skillDelivery?: PwrAgentSkillDelivery }) => Promise<string | undefined>;
};

type JobMonitorCatalogListing = { scope: string; enabled?: boolean };

export type AgentToolMcpServerLike = {
  callFromScript?: AgentToolMcpServer["callFromScript"];
  desktopScriptTools?: AgentToolMcpServer["desktopScriptTools"];
  scriptCatalog?: AgentToolMcpServer["scriptCatalog"];
  registerClient(
    context: AgentToolMcpClientContext,
  ): Promise<AgentToolMcpRegistration>;
  registerCodexClient?(context: AgentToolMcpClientContext): Promise<CodexAgentToolMcpRegistration>;
  registerOwnedClient?(
    context: AgentToolMcpClientContext,
    owned: OwnedCodexProcess,
  ): Promise<OwnedAgentToolMcpRegistration | undefined>;
  close(): Promise<void>;
};

export type AgentToolMcpCatalogId =
  | ResolvedAgentToolCatalog["id"]
  | "managed_review";

/**
 * `id` is required: `authorizeToolCall` resolves a catalog's RBAC category
 * from it, and a catalog without one would dispatch every tool it owns with no
 * permission check rather than failing closed.
 */
export type AgentToolMcpCatalog = {
  id: AgentToolMcpCatalogId;
  scriptEnabled?: boolean;
  router: ResolvedAgentToolCatalog["router"];
};

export type AgentToolMcpAuthorization = {
  backend: AppServerBackendKind;
  catalogId?: AgentToolMcpCatalogId;
  /** Set only by the ACP transport, never taken from a caller's tool arguments. */
  discovery?: { targetName: string } | { restrictSearch: (names: readonly string[]) => void };
  threadId: string;
  tool: string;
  turnId: string;
  arguments?: unknown;
};

export type CodexAgentToolMcpResult = {
  threadId: string;
  tool: string;
  arguments?: unknown;
  result: AgentMcpToolCallResponse;
};

export type AgentToolMcpServerOptions = {
  verifyCodexThreadId?: boolean;
  codexRelayExecutable?: () => string;
  resolveCatalogs: (
    context: AgentToolMcpClientContext,
    scope?: "orientation" | "file_outline",
  ) => AgentToolMcpCatalog[] | Promise<AgentToolMcpCatalog[]>;
  resolveCallContext: (
    context: AgentToolMcpClientContext,
  ) =>
    | ResolvedAgentToolMcpCallContext
    | Promise<ResolvedAgentToolMcpCallContext | undefined>
    | undefined;
  onSetupRefusal?: (context: ResolvedAgentToolMcpCallContext, id: string) => void;
  authorizeToolCall?: (
    params: AgentToolMcpAuthorization,
  ) => string | null | undefined | Promise<string | null | undefined>;
  discoverScriptTools?: (
    context: ResolvedAgentToolMcpCallContext, entries: { tool: string; catalogId: AgentToolMcpCatalogId }[],
  ) => Promise<{ visible: ReadonlySet<string>; executionMode: ThreadExecutionMode }>;
  /**
   * Whether a client may see a tool. A contained member lists only its
   * allowed tools; `authorizeToolCall` still refuses the rest per call.
   */
  isToolAdvertised?: (name: string, context: AgentToolMcpClientContext) => boolean | Promise<boolean>;
  onCodexToolResult?: (call: CodexAgentToolMcpResult) => void;
  resolveToolResultReminder?: (
    context: ResolvedAgentToolMcpCallContext,
  ) => Promise<string | undefined>;
  /** Overrides AGENT_TOOL_MCP_PROGRESS_INTERVAL_MS. */
  progressIntervalMs?: number;
  /**
   * Writes the bundled skills to disk and returns their folder, so an agent
   * that cannot load them natively can be told where each SKILL.md is.
   */
  resolveBundledSkillRoot?: () => Promise<string>;
};

export class AgentToolMcpServer implements AgentToolMcpServerLike {
  private readonly contextsByToken = new Map<
    string,
    AgentToolMcpClientContext
  >();
  private readonly codexStdioTokens = new Set<string>();
  private readonly tokensByBoundThread = new Map<string, string>();
  private readonly codexCheckoutListings = new Map<string, readonly string[]>();
  private readonly jobMonitorListings = new Map<string, JobMonitorCatalogListing>();
  private readonly ownedClientReleases = new WeakMap<OwnedCodexProcess["child"], Set<() => void>>();
  private readonly sessionSigningKey = randomBytes(32);
  private readonly connectionsWithoutRequests = new Set<Socket>();
  /** Ends each open standalone event stream (a client's GET). */
  private readonly standaloneStreams = new Set<() => void>();
  private httpServer?: NodeHttpServer;
  private port?: number;
  private startPromise?: Promise<void>;
  private closed = false;
  private readonly codexIpc: CodexAgentToolIpc;

  constructor(private readonly options: AgentToolMcpServerOptions) {
    this.codexIpc = new CodexAgentToolIpc(
      (socket, token, isAuthorized) => this.openCodexSession(socket, token, isAuthorized),
      options.codexRelayExecutable,
    );
  }

  async registerClient(
    context: AgentToolMcpClientContext,
  ): Promise<AgentToolMcpRegistration> {
    if (this.closed) {
      throw new Error("PwrAgent MCP server is closed.");
    }
    await this.ensureStarted();
    const token = this.tokenForContext(context);
    const listing: JobMonitorCatalogListing | undefined = context.observeJobMonitorCatalog
      ? { scope: randomUUID() } : undefined;
    if (listing) this.jobMonitorListings.set(token, listing);
    const url = new URL(`http://${LOOPBACK_HOST}:${this.port}${context.sessionRegistration ? SCOPED_MCP_PATH : MCP_PATH}`);
    if (listing) url.searchParams.set(JOB_MONITOR_CATALOG_SCOPE, listing.scope);
    agentToolMcpLog.info("registered MCP client", {
      backend: context.backend,
      threadId: context.threadId ?? null,
    });
    return {
      server: {
        name: PWRAGENT_TOOL_NAMESPACE,
        type: "http",
        url: url.toString(),
        headers: [
          {
            name: "Authorization",
            value: `Bearer ${token}`,
          },
        ],
      },
      ...this.registration(token, context, listing),
    };
  }

  async registerCodexClient(context: AgentToolMcpClientContext): Promise<CodexAgentToolMcpRegistration> {
    if (context.backend !== "codex" || this.closed) throw new Error("Codex MCP registration is unavailable.");
    const token = this.tokenForContext(context, "stdio");
    this.codexStdioTokens.add(token);
    try {
      const server = await this.codexIpc.configuration(token);
      return { server, ...this.registration(token, context, undefined, "stdio") };
    } catch (error) {
      this.registration(token, context).revokeUnbound?.();
      throw error;
    }
  }

  async registerOwnedClient(
    context: AgentToolMcpClientContext,
    owned: OwnedCodexProcess,
  ): Promise<OwnedAgentToolMcpRegistration | undefined> {
    if (this.closed || process.platform !== "darwin" || context.backend === "codex") return undefined;
    const token = randomBytes(32).toString("base64url");
    const threadId = context.threadId?.trim() || undefined;
    this.contextsByToken.set(token, { ...context, threadId });
    this.codexStdioTokens.add(token);
    const listing = context.observeJobMonitorCatalog ? { scope: randomUUID() } : undefined;
    if (listing) this.jobMonitorListings.set(token, listing);
    const releases = this.ownedClientReleases.get(owned.child) ?? new Set<() => void>();
    if (!this.ownedClientReleases.has(owned.child)) {
      this.ownedClientReleases.set(owned.child, releases);
      owned.child.once("close", () => {
        for (const release of releases) release();
        this.ownedClientReleases.delete(owned.child);
      });
    }
    const revoke = () => {
      releases.delete(revoke);
      this.contextsByToken.delete(token);
      this.codexStdioTokens.delete(token);
      this.jobMonitorListings.delete(token);
      this.codexIpc.revoke(token);
    };
    releases.add(revoke);
    try {
      const server = await this.codexIpc.configuration(token);
      await this.codexIpc.bindRuntime(token, owned);
      return {
        server: { name: PWRAGENT_TOOL_NAMESPACE, type: "stdio", ...server },
        ...this.registration(token, context, listing, null),
        revoke,
      };
    } catch {
      revoke();
      return undefined;
    }
  }

  private registration(
    token: string,
    context: AgentToolMcpClientContext,
    listing?: JobMonitorCatalogListing,
    transport: "http" | "stdio" | null = "http",
  ): AgentToolRegistration {
    return {
      ...(listing ? {
        readListedJobMonitorCreation: () => this.jobMonitorListings.get(token) === listing ? listing.enabled : undefined,
      } : {}),
      readListedCheckoutTools: () => this.codexCheckoutListings.get(token),
      readCapabilityOrientation: async (options) => {
        const current = this.contextsByToken.get(token);
        if (!current || current.managedReview) return undefined;
        const catalog = await this.resolveMcpTools(current, CAPABILITY_PROMPT_TOOLS);
        const discovery = await this.resolveAcpDiscoveryTools(current, catalog);
        const skills = catalog.some(({ name }) => name === READ_TOOL_GUIDE)
          ? await this.skillIndex(current, options?.skillDelivery)
          : undefined;
        // A session can close or bind to a different thread during lookup.
        if (this.contextsByToken.get(token) !== current) return undefined;
        return this.capabilityOrientation(current, catalog, discovery, skills);
      },
      readTool: async (name, scope = "listed") => {
        const current = this.contextsByToken.get(token);
        if (!current) return undefined;
        if (scope === "listed" && usesAcpCatalogDiscovery(current)) {
          const wrapper = ACP_MCP_TOOL_DISCOVERY.find((tool) => tool.name === name);
          if (wrapper) return (await this.resolveAcpDiscoveryTools(current)).find((tool) => tool.name === name);
          if (current.stdioFallback && ORIENTED_PWRAGENT_TOOLS.has(name)) return undefined;
          if (!directAcpTool(current, name) && canDeferAcpTools(await this.resolveAcpDiscoveryTools(current))) return undefined;
        }
        return await this.resolveMcpTool(current, name);
      },
      revokeUnbound: () => {
        if (this.contextsByToken.get(token)?.threadId) return;
        this.contextsByToken.delete(token);
        this.codexStdioTokens.delete(token);
        this.codexIpc.revoke(token);
        this.codexCheckoutListings.delete(token);
        this.jobMonitorListings.delete(token);
      },
      ...(context.sessionRegistration ? {
        releaseSessionRegistration: () => {
          this.contextsByToken.delete(token);
          this.codexCheckoutListings.delete(token);
          this.jobMonitorListings.delete(token);
        },
      } : {}),
      bindThread: (threadId) => {
        const normalizedThreadId = threadId.trim();
        const current = this.contextsByToken.get(token);
        if (!normalizedThreadId || !current || (current.threadId && current.threadId !== normalizedThreadId)) {
          return;
        }
        const bound = {
          ...current,
          threadId: normalizedThreadId,
        };
        this.contextsByToken.set(token, bound);
        agentToolMcpLog.info("bound MCP client to thread", {
          backend: bound.backend,
          previousThreadId: current.threadId ?? null,
          threadId: normalizedThreadId,
        });
        if (transport && !context.sessionRegistration) {
          const key = boundThreadKey(bound, normalizedThreadId, transport);
          if (!this.tokensByBoundThread.has(key)) this.tokensByBoundThread.set(key, token);
        }
      },
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.codexIpc.close();
    await this.startPromise?.catch(() => undefined);
    const httpServer = this.httpServer;
    this.httpServer = undefined;
    if (httpServer?.listening) {
      await new Promise<void>((resolve, reject) => {
        httpServer.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
        // HTTP idle cleanup can miss sockets before their first request. The
        // fetch pool replaces an aborted SSE connection with just such a socket.
        // It owns no admitted work, so shutdown must release it explicitly.
        for (const socket of this.connectionsWithoutRequests) socket.destroy();
        // A client's standalone event stream carries no call either, and its
        // client may never hang up. Ending it finishes its response, which
        // releases the connection.
        for (const end of this.standaloneStreams) end();
      });
    }
    this.port = undefined;
    this.contextsByToken.clear();
    this.codexStdioTokens.clear();
    this.tokensByBoundThread.clear();
    this.jobMonitorListings.clear();
    this.codexCheckoutListings.clear();
  }

  private tokenForContext(context: AgentToolMcpClientContext, transport: "http" | "stdio" = "http"): string {
    const normalizedThreadId = context.threadId?.trim();
    const normalizedContext = {
      backend: context.backend,
      ...(context.stdioFallback ? { stdioFallback: context.stdioFallback } : {}),
      ...(context.managedReview ? { managedReview: true } : {}),
      ...(context.taskMonitor ? { taskMonitor: true as const } : {}),
      ...(context.federationPlacementOnly ? { federationPlacementOnly: true as const } : {}),
      ...(context.checkoutBridge ? { checkoutBridge: context.checkoutBridge } : {}),
      ...(context.tokenMiserEnabled ? { tokenMiserEnabled: true } : {}),
      ...(normalizedThreadId ? { threadId: normalizedThreadId } : {}),
    };
    if (normalizedThreadId && !context.sessionRegistration) {
      const key = boundThreadKey(context, normalizedThreadId, transport);
      const existing = this.tokensByBoundThread.get(key);
      if (existing) {
        this.contextsByToken.set(existing, normalizedContext);
        return existing;
      }
    }
    const token = randomBytes(32).toString("base64url");
    this.contextsByToken.set(token, normalizedContext);
    if (normalizedThreadId && !context.sessionRegistration) {
      this.tokensByBoundThread.set(
        boundThreadKey(context, normalizedThreadId, transport),
        token,
      );
    }
    return token;
  }

  private async ensureStarted(): Promise<void> {
    if (!this.startPromise) {
      this.startPromise = this.start().catch((error) => {
        this.startPromise = undefined;
        throw error;
      });
    }
    await this.startPromise;
  }

  private async start(): Promise<void> {
    const httpServer = createHttpServer((request, response) => {
      this.connectionsWithoutRequests.delete(request.socket);
      // Shutdown closes idle connections at once but lets an admitted response
      // finish. Once it has, nothing but the client's keep-alive timer (about
      // 3 seconds in undici) would close that connection, and close() would
      // wait for it. Release it as soon as its response is done.
      const socket = request.socket;
      response.once("finish", () => {
        if (this.closed) socket.destroySoon();
      });
      void this.handleHttpRequest(request, response).catch((error) => {
        agentToolMcpLog.error("MCP request failed", {
          error: error instanceof Error ? error.message : String(error),
        });
        if (!response.headersSent) {
          writeJsonResponse(response, 500, {
            jsonrpc: "2.0",
            error: {
              code: -32603,
              message: "Internal MCP server error.",
            },
            id: null,
          });
        } else if (!response.writableEnded) {
          response.end();
        }
      });
    });
    httpServer.on("connection", (socket) => {
      if (this.closed) {
        socket.destroy();
        return;
      }
      this.connectionsWithoutRequests.add(socket);
      socket.once("close", () => this.connectionsWithoutRequests.delete(socket));
    });
    await listenOnLoopback(httpServer);
    const address = httpServer.address() as AddressInfo | null;
    if (!address || typeof address.port !== "number") {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      throw new Error("PwrAgent MCP server did not receive a loopback port.");
    }
    httpServer.on("error", (error) => {
      agentToolMcpLog.error("MCP HTTP server error", {
        error: error.message,
      });
    });
    this.httpServer = httpServer;
    this.port = address.port;
    agentToolMcpLog.info("MCP server listening", {
      address: LOOPBACK_HOST,
      port: address.port,
      transport: "streamable_http",
    });
  }

  private async handleMcpProtocolRequest(params: {
    request: Request;
    token: string;
    clientContext: AgentToolMcpClientContext;
    responseFlushed?: Promise<void>;
  }): Promise<Response> {
    // A reload gets a distinct URL scope even when the thread keeps its
    // bearer. Sign the MCP session for that scope so another connection's
    // listing cannot satisfy the reload, including an in-flight old list.
    const scope = new URL(params.request.url).searchParams.get(JOB_MONITOR_CATALOG_SCOPE);
    const sessionKey = scope ? `${params.token}:${scope}` : params.token;
    const listing = this.jobMonitorListings.get(params.token);
    const observedListing = listing?.scope === scope ? listing : undefined;
    if (params.request.method !== "POST" && params.request.headers.get("Mcp-Protocol-Version") === MODERN_MCP_VERSION) {
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    }
    const body = await readMcpRequestBody(params.request);
    const { isInitializeRequest, SUPPORTED_PROTOCOL_VERSIONS } = await mcpTypes.load();
    const check = params.request.method === "POST"
      ? checkAgentMcpRequest(body, SUPPORTED_PROTOCOL_VERSIONS, params.request.headers)
      : undefined;
    if (check?.kind === "error") return Response.json(check.response, { status: check.status });
    const modern = check?.kind === "modern";
    const sessionId = modern ? null : params.request.headers.get(MCP_SESSION_HEADER);
    const sessionNonce = sessionId === null ? undefined : this.verifySession(sessionId, sessionKey);
    if (sessionId !== null && !sessionNonce) {
      return Response.json({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null }, { status: 404 });
    }
    if (sessionNonce && params.request.method === "DELETE") {
      // Signed sessions carry identity only and expire with the server.
      return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
    }
    // A tool call can wait for the operator, a renderer or long work, so it
    // is answered as a stream whose headers go out at once. Every other
    // request answers at once and stays a single JSON response.
    const { WebStandardStreamableHTTPServerTransport } = await mcpServerStreamableHttp.load();
    const messages = Array.isArray(body) ? body : [body];
    const streamed = (modern || params.clientContext.stdioFallback !== true) && messages.some((message) =>
      !!message && typeof message === "object" && (message as { method?: unknown }).method === "tools/call");
    const initializing = messages.some(isInitializeRequest);
    if (initializing && sessionNonce) {
      return Response.json({ jsonrpc: "2.0", error: { code: -32600, message: "Session already initialized" }, id: null }, { status: 400 });
    }
    // Let the SDK issue the session header on initialize. Later requests
    // verify the signed identity here and keep their isolated transports.
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: !streamed,
      sessionIdGenerator: initializing ? () => this.createSession(sessionKey) : undefined,
    });
    const toolCalls: Promise<unknown>[] = [];
    const clientGone = new AbortController();
    const disconnectSignal = AbortSignal.any([clientGone.signal, params.request.signal]);
    // Each HTTP request gets a fresh SDK server. Only initialize and workflow
    // resources consume its metadata. Tool handlers resolve live policy below.
    const needsWorkflow = messages.some((message) => {
      const method = (message as { method?: unknown } | null)?.method;
      return method === "skills/list" || method === "skills/get" || method === "resources/list" || method === "resources/read";
    });
    const mcpServer = await this.createProtocolServer({
      metadata: initializing ? "full" : needsWorkflow && !modern ? "workflow" : "none",
      readContext: () => params.clientContext,
      sessionNonce,
      token: params.token,
      disconnectSignal,
      beginToolCall: (requestId, signal) => ({ requestId, signal, responseFlushed: params.responseFlushed }),
      onToolCall: (call) => toolCalls.push(call.catch(() => undefined)),
      ...(observedListing ? { observedListing } : {}),
      ...(modern ? { isAuthorized: () => this.contextsByToken.get(params.token) === params.clientContext } : {}),
    });
    await mcpServer.connect(transport);
    const close = async () => {
      // Never close before a call settles: closing aborts it, and a call that
      // already raised a card or started work must finish as it would have.
      await Promise.all(toolCalls);
      await mcpServer.close().catch(() => undefined);
    };
    let response: Response;
    try {
      // We have already verified the 2026 routing headers against the body.
      // SDK 1.x only understands initialization-era headers. Retain its
      // framing, content negotiation, cancellation and response streaming.
      if (modern) {
        params.request.headers.delete("mcp-protocol-version");
        params.request.headers.delete("mcp-session-id");
      }
      response = await transport.handleRequest(params.request, {
        ...(modern ? { parsedBody: body } : {}),
        authInfo: {
          token: params.token,
          clientId: `${PWRAGENT_TOOL_NAMESPACE}:${params.clientContext.backend}`,
          scopes: ["tools"],
        },
      });
    } catch (error) {
      await close();
      throw error;
    }
    if (modern) {
      response.headers.set("Cache-Control", "private, no-store");
      if (streamed) response.headers.set("X-Accel-Buffering", "no");
    }
    if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      await close();
      return response;
    }
    return new Response(closeWhenDone(response.body, close, () => clientGone.abort()), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  private async createProtocolServer(params: {
    metadata: "full" | "workflow" | "none";
    readContext: () => AgentToolMcpClientContext;
    sessionNonce?: string;
    token: string;
    disconnectSignal: AbortSignal;
    beginToolCall: (id: RequestId, signal: AbortSignal) => CallToolExtra;
    onToolCall?: (call: Promise<unknown>) => void;
    observedListing?: JobMonitorCatalogListing;
    isAuthorized?: () => boolean;
  }) {
    const [
      { Server: McpProtocolServer },
      {
        CallToolRequestSchema, ErrorCode, ListResourcesRequestSchema, ListResourceTemplatesRequestSchema,
        ListToolsRequestSchema, McpError, PingRequestSchema, ReadResourceRequestSchema, SUPPORTED_PROTOCOL_VERSIONS,
      },
      { DiscoverRequestSchema, ListSkillsRequestSchema, GetSkillRequestSchema },
    ] = await Promise.all([mcpServerSdk.load(), mcpTypes.load(), agentRequestSchemas.load()]);
    const context = params.readContext();
    const describe = async (current: AgentToolMcpClientContext, metadata: typeof params.metadata) => {
      const catalog = metadata === "none" ? [] : await this.resolveMcpTools(current);
      const toolNames = catalog.map((tool) => tool.name);
      const discoveryTools = metadata === "full" ? await this.resolveAcpDiscoveryTools(current, catalog) : [];
      const deferTools = canDeferAcpTools(discoveryTools);
      const oriented = Boolean(this.capabilityOrientation(current, catalog, discoveryTools));
      const instructions = current.managedReview
        ? "PwrAgent in-memory review candidate ledger for this review turn."
        : buildPwrAgentMcpInstructions(toolNames, oriented)
          + (deferTools && !oriented ? ` ${ACP_MCP_TOOL_DISCOVERY_INSTRUCTIONS}` : "")
          + (usesManagedAcpConnectionGateway(current.backend) && toolNames.includes("search_mcp_tools") && toolNames.includes("call_mcp_tool")
            ? ` ${ACP_MCP_CONNECTION_INSTRUCTIONS}` : "");
      return { instructions, toolNames };
    };
    const initial = await describe(context, params.metadata);
    const mcpServer = new McpProtocolServer(AGENT_MCP_SERVER_INFO, {
      capabilities: {
        tools: {},
        resources: {},
        extensions: { [PWRAGENT_SKILLS_EXTENSION]: {} },
      },
      instructions: initial.instructions,
    });
    // Registration can be revoked or rebound while policy is being resolved.
    const checkRegistration = (current: AgentToolMcpClientContext) => {
      params.disconnectSignal.throwIfAborted();
      if (params.isAuthorized?.() === false || this.contextsByToken.get(params.token) !== current) {
        throw new McpError(ErrorCode.InvalidRequest, "The MCP registration has ended.");
      }
    };
    // Modern requests can be the first on a channel or arrive after a
    // policy change. Never borrow the previous request's capabilities.
    mcpServer.setRequestHandler(DiscoverRequestSchema, async (request) => {
      const current = params.readContext();
      const { instructions, toolNames } = await describe(current, "full");
      checkRegistration(current);
      const receiptTools = toolNames.filter((name) => MCP_TOOLS_REQUIRING_RECEIPT.has(name));
      return agentMcpResult(request, {
        supportedVersions: [MODERN_MCP_VERSION, ...SUPPORTED_PROTOCOL_VERSIONS],
        capabilities: {
          tools: {},
          resources: {},
          ...(toolNames.includes(READ_TOOL_GUIDE) ? { extensions: { [PWRAGENT_SKILLS_EXTENSION]: {} } } : {}),
        },
        instructions: instructions + (receiptTools.length
          ? ` For retry deduplication on ${receiptTools.join(", ")}, optionally pass idempotencyKey in the tool arguments or set params._meta["${MCP_IDEMPOTENCY_KEY}"] to a unique nonblank string of up to 256 characters. Reuse it only for retries of that operation in this turn.`
          : ""),
      });
    });
    mcpServer.setRequestHandler(PingRequestSchema, (request) => agentMcpResult(request, {}, false));
    const skillsFor = async (request: AgentMcpRequest) => {
      if (!usesModernMcp(request)) return initial.toolNames.includes(READ_TOOL_GUIDE) ? PWRAGENT_WORKFLOW_SKILLS : [];
      const current = params.readContext();
      const allowed = await this.resolveMcpTool(current, READ_TOOL_GUIDE);
      checkRegistration(current);
      return allowed ? PWRAGENT_WORKFLOW_SKILLS : [];
    };
    mcpServer.setRequestHandler(ListSkillsRequestSchema, async (request) => {
      rejectSkillCursor(request.params?.cursor);
      return agentMcpResult(request, { skills: (await skillsFor(request)).map((skill) => skill.entry) });
    });
    mcpServer.setRequestHandler(GetSkillRequestSchema, async (request) => {
      // The SDK maps thrown schema errors to InternalError. Validate extension
      // arguments here so malformed skill requests return InvalidParams.
      const uri = request.params?.uri;
      if (typeof uri !== "string") {
        throw new McpError(ErrorCode.InvalidParams, "skills/get requires a skill URI.");
      }
      const skill = (await skillsFor(request)).find((candidate) => candidate.entry.uri === uri);
      if (!skill) {
        throw new McpError(ErrorCode.InvalidParams, "Unknown skill URI.");
      }
      return agentMcpResult(request, { skill: skill.entry });
    });
    mcpServer.setRequestHandler(ListResourcesRequestSchema, async (request) => {
      rejectSkillCursor(request.params?.cursor);
      return agentMcpResult(request, { resources: (await skillsFor(request)).flatMap((skill) => skill.resources) });
    });
    mcpServer.setRequestHandler(ListResourceTemplatesRequestSchema, async (request) => {
      rejectSkillCursor(request.params?.cursor);
      return agentMcpResult(request, { resourceTemplates: [] });
    });
    mcpServer.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const content = (await skillsFor(request))
        .flatMap((skill) => skill.contents)
        .find((candidate) => candidate.uri === request.params.uri);
      if (!content) {
        throw new McpError(usesModernMcp(request) ? ErrorCode.InvalidParams : -32002, "Unknown resource URI.");
      }
      return agentMcpResult(request, { contents: [content] });
    });
    mcpServer.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
      const current = params.readContext();
      const catalog = await this.resolveMcpTools(current);
      const discoveryTools = await this.resolveAcpDiscoveryTools(current, catalog);
      // A cancelled request or retired stream cannot acknowledge a listing.
      extra.signal.throwIfAborted();
      const modern = usesModernMcp(request);
      if (modern) checkRegistration(current);
      else if (params.isAuthorized?.() === false) return { tools: [] };
      const deferTools = canDeferAcpTools(discoveryTools);
      // Only defer tools if the agent may invoke them through the dispatcher.
      const tools = [
        ...catalog.filter(({ name }) => deferTools
          ? directAcpTool(current, name)
          : !current.stdioFallback || !ORIENTED_PWRAGENT_TOOLS.has(name))
          .map((entry) => {
            const tool = modern ? withMcpReceiptKey(entry) : entry;
            const backend = current.backend;
            if (tool.name === FILE_OUTLINE && (backend === "claude" || backend === "acp:antigravity")) {
              return {
                ...tool,
                description: "Locate symbols and line ranges before reading JS/TS, Python, Go or Rust.",
                inputSchema: compactSearchSchema(tool.inputSchema, 0),
                ...(backend === "claude" ? { _meta: { "anthropic/alwaysLoad": true } } : {}),
              };
            }
            return deferTools && backend === "acp:antigravity"
              ? {
                  ...tool,
                  description: compactSearchDescription(
                    tool.description,
                    ANTIGRAVITY_HOT_DIRECT_MCP_TOOLS.has(tool.name) ? 140 : 180,
                  ),
                  inputSchema: compactSearchSchema(
                    tool.inputSchema,
                    ANTIGRAVITY_HOT_DIRECT_MCP_TOOLS.has(tool.name) ? 0 : 56,
                  ),
                }
              : tool;
          }),
        ...discoveryTools,
      ];
      if (current.backend === "codex" && this.contextsByToken.has(params.token)) {
        this.codexCheckoutListings.set(params.token, tools.filter(tool => tool.name.startsWith("resource_checkout_")).map(tool => tool.name));
      }
      if (params.observedListing && (params.sessionNonce || usesModernMcp(request))) {
        params.observedListing.enabled = (deferTools ? catalog : tools).some(({ name }) => name === CREATE_JOB_MONITOR);
      }
      return agentMcpResult(request, { tools });
    });
    mcpServer.setRequestHandler(
      CallToolRequestSchema,
      async (request, extra) => {
        // Cancellation can arrive in the same read, before this SDK callback
        // runs. An aborted request will never send a reply to settle a flush.
        extra.signal.throwIfAborted();
        if (usesModernMcp(request)) params.disconnectSignal.throwIfAborted();
        const invocation = params.beginToolCall(extra.requestId, extra.signal);
        const stopped = AbortSignal.any([params.disconnectSignal, invocation.signal]);
        const progressToken = request.params._meta?.progressToken;
        // One counter for heartbeats and reported lines: MCP requires the
        // progress value to increase with every notification.
        let progress = 0;
        let message = AGENT_TOOL_MCP_DEFAULT_PROGRESS_MESSAGE;
        let lastSentAt = Number.NEGATIVE_INFINITY;
        let settled = false;
        const sendProgress = () => {
          if (settled) return;
          progress += 1;
          lastSentAt = Date.now();
          void extra.sendNotification({
            method: "notifications/progress",
            params: { progressToken: progressToken!, progress, message },
          }).catch(() => undefined);
        };
        // The native bridge relays upstream units and totals unchanged. A
        // synthetic heartbeat would share that token and corrupt its counter.
        const relayUpstream = context.stdioFallback === "managed-connections"
          && request.params.name === "call_mcp_tool";
        const reportMcpProgress = !relayUpstream || progressToken === undefined ? undefined : (update: Progress) => {
          if (!settled) void extra.sendNotification({
            method: "notifications/progress", params: { ...update, progressToken },
          }).catch(() => undefined);
        };
        const heartbeat = progressToken === undefined || relayUpstream
          ? undefined
          : setInterval(sendProgress, this.options.progressIntervalMs ?? AGENT_TOOL_MCP_PROGRESS_INTERVAL_MS);
        heartbeat?.unref?.();
        // A client that stopped reading no longer needs progress.
        const stopHeartbeat = () => {
          settled = true;
          clearInterval(heartbeat);
        };
        stopped.addEventListener("abort", stopHeartbeat, { once: true });
        const reportProgress = progressToken === undefined || relayUpstream
          ? undefined
          : (line: string) => {
              message = line;
              if (Date.now() - lastSentAt >= AGENT_TOOL_MCP_REPORTED_PROGRESS_MIN_GAP_MS) sendProgress();
            };
        const call = this.callTool(request, invocation, params.token, stopped, params.sessionNonce,
          reportProgress, reportMcpProgress, params.isAuthorized);
        params.onToolCall?.(call);
        try {
          return agentMcpResult(request, await call, false);
        } finally {
          stopped.removeEventListener("abort", stopHeartbeat);
          stopHeartbeat();
        }
      },
    );
    return mcpServer;
  }

  private async openCodexSession(socket: Socket, token: string, isAuthorized: () => boolean): Promise<void> {
    const context = this.contextsByToken.get(token);
    if (!context || !this.codexStdioTokens.has(token) || !isAuthorized()) {
      socket.destroy();
      return;
    }
    const types = await mcpTypes.load();
    const disconnected = new AbortController();
    // The SDK ignores falsy cancellation IDs and processes notifications
    // asynchronously. A fresh positive ID per request keeps a late cancellation
    // from reaching a replacement that reused the same wire ID.
    let lastSdkId = 0;
    const sdkIds = new Map<RequestId, number>();
    const pending = new Map<RequestId, {
      wireId: RequestId;
      call?: { cancel: AbortController; flush: ReturnType<typeof createResponseFlush> };
    }>();
    const retire = (sdkId: RequestId) => {
      const entry = pending.get(sdkId);
      if (entry) {
        pending.delete(sdkId);
        sdkIds.delete(entry.wireId);
      }
      return entry;
    };
    const server = await this.createProtocolServer({
      metadata: "full",
      readContext: () => this.contextsByToken.get(token) ?? context,
      token,
      sessionNonce: randomUUID(),
      disconnectSignal: disconnected.signal,
      observedListing: this.jobMonitorListings.get(token),
      isAuthorized,
      beginToolCall: (id, signal) => {
        const entry = pending.get(id);
        if (!entry) throw new Error("The Codex MCP request has ended.");
        const call = { cancel: new AbortController(), flush: createResponseFlush() };
        entry.call = call;
        return {
          requestId: entry.wireId,
          signal: AbortSignal.any([signal, call.cancel.signal]),
          responseFlushed: call.flush.promise,
        };
      },
    });
    if (!isAuthorized()) {
      socket.destroy();
      return;
    }
    socket.setTimeout(10_000, () => socket.destroy());
    let initializeId: number | undefined;
    let initializeAnswered = false;
    const write = async (message: JSONRPCMessage, flush?: ReturnType<typeof createResponseFlush>) => {
      if (!isAuthorized() || socket.writableLength > 4 * PWRAGENT_MCP_HTTP_MAX_REQUEST_BYTES) {
        const error = new Error("Codex MCP connection is unavailable.");
        flush?.finish(error);
        socket.destroy();
        throw error;
      }
      await new Promise<void>((resolve, reject) => {
        socket.write(JSON.stringify(message) + "\n", (error) => {
          flush?.finish(error ?? undefined);
          if (error) reject(error);
          else resolve();
        });
      });
    };
    const transport: Transport = {
      async start() {},
      async close() { socket.destroy(); },
      async send(message) {
        if ((types.isJSONRPCResultResponse(message) || types.isJSONRPCErrorResponse(message)) && message.id !== undefined) {
          const entry = retire(message.id);
          if (!entry) return;
          if (message.id === initializeId) initializeAnswered = types.isJSONRPCResultResponse(message);
          return write({ ...message, id: entry.wireId }, entry.call?.flush);
        }
        return write(message);
      },
    };
    socket.once("close", () => {
      disconnected.abort();
      for (const entry of pending.values()) entry.call?.flush.finish(new Error("Codex MCP connection closed."));
      pending.clear();
      sdkIds.clear();
      transport.onclose?.();
    });
    await server.connect(transport);
    // Frame before SDK deserialization. A socket read may complete several
    // requests, and rejoining a partial line on every read is quadratic.
    // Reserve one byte of the existing wire limit for the newline.
    const frames = new McpStdioFrameReader(PWRAGENT_MCP_HTTP_MAX_REQUEST_BYTES - 1);
    let initialized = false;
    const receive = (line: string) => {
      if (!isAuthorized()) return void socket.destroy();
      // Check modern metadata before the SDK can reject the whole frame.
      // Write protocol errors directly using the caller's original ID.
      const raw: unknown = JSON.parse(line);
      let modern = false;
      if (raw && typeof raw === "object" && "method" in raw && "id" in raw
        && (typeof raw.id === "string" || typeof raw.id === "number")) {
        if (sdkIds.has(raw.id) || pending.size >= 64) return void socket.destroy();
        let check = checkAgentMcpRequest(raw, types.SUPPORTED_PROTOCOL_VERSIONS);
        if (!initialized && check.kind === "legacy" && raw.method !== "initialize") {
          check = missingMetadata(raw.id);
        }
        if (check.kind === "error") {
          void write(check.response).catch(() => socket.destroy());
          return;
        }
        modern = check.kind === "modern";
      }
      const message = types.JSONRPCMessageSchema.parse(raw);
      const request = types.isJSONRPCRequest(message);
      if (modern) {
        socket.setTimeout(0);
      } else if (!initialized && !(types.isJSONRPCNotification(message) && message.method === "notifications/cancelled")) {
        if (initializeAnswered && types.isInitializedNotification(message)) {
          initialized = true;
          socket.setTimeout(0);
        } else if (initializeId !== undefined || !request || !types.isInitializeRequest(message)) {
          return void socket.destroy();
        }
      }
      if (request) {
        const sdkId = ++lastSdkId;
        if (!initialized && !modern) initializeId = sdkId;
        sdkIds.set(message.id, sdkId);
        pending.set(sdkId, { wireId: message.id });
        transport.onmessage?.({ ...message, id: sdkId });
        return;
      }
      if (types.isJSONRPCNotification(message) && message.method === "notifications/cancelled") {
        const cancelled = types.CancelledNotificationSchema.safeParse(message);
        if (!cancelled.success || cancelled.data.params.requestId === undefined) return;
        const sdkId = sdkIds.get(cancelled.data.params.requestId);
        if (sdkId === undefined) return;
        const call = retire(sdkId)?.call;
        call?.cancel.abort();
        call?.flush.finish(new Error("The Codex MCP request was cancelled."));
        transport.onmessage?.({ ...message, params: { ...cancelled.data.params, requestId: sdkId } });
        return;
      }
      transport.onmessage?.(message);
    };
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of frames.push(chunk)) {
          if (frame.kind === "oversized") return void socket.destroy();
          receive(frame.text);
          if (socket.destroyed) return;
        }
        if (frames.skippingOversizedLine) socket.destroy();
      } catch {
        // Invalid wire input terminates just this session.
        socket.destroy();
      }
    });
    socket.resume();
  }

  private async callTool(
    request: CallToolRequest,
    extra: CallToolExtra,
    token: string,
    stopped: AbortSignal,
    sessionNonce: string | undefined,
    reportProgress?: (message: string) => void,
    reportMcpProgress?: (update: Progress) => void,
    isAuthorized?: () => boolean,
  ): Promise<AgentMcpToolCallResponse> {
    const clientContext = this.contextsByToken.get(token);
    if (!clientContext || isAuthorized?.() === false) {
      return forbiddenMcpResponse("Unknown PwrAgent MCP client.");
    }
    if (!clientContext.threadId) {
      return forbiddenMcpResponse(
        "PwrAgent MCP tools are callable only after the client is bound to a thread.",
      );
    }
    // Codex native subagents can inherit the parent's connection config.
    if (this.options.verifyCodexThreadId
      && clientContext.backend === "codex"
      && request.params._meta?.threadId !== clientContext.threadId) {
      return forbiddenMcpResponse("The Codex tool call must identify the registered thread.");
    }
    const modern = usesModernMcp(request);
    const callContext = await this.options.resolveCallContext(clientContext);
    if (!callContext) {
      agentToolMcpLog.warn("MCP tool rejected: no unique active turn", {
        backend: clientContext.backend,
        threadId: clientContext.threadId,
        tool: request.params.name,
      });
      return forbiddenMcpResponse(
        "PwrAgent MCP tools are callable only during an active turn on the registered thread.",
      );
    }
    // No approval tool is registered. Only audit a refusal for the verified
    // requesting thread, without trusting any caller-supplied actor or grants.
    const { name: operation, arguments: input } = request.params;
    if (operation === "setup_approve" || (operation === "setup_request" && input?.action === "approve")) {
      const id = input?.proposalId ?? input?.id;
      if (typeof id === "string" && id.length === 36 && (!isAuthorized || isAuthorized())) {
        try { this.options.onSetupRefusal?.(callContext, id); } catch { /* Always refuse. */ }
      }
      return forbiddenMcpResponse("Only the local operator can approve a setup proposal.");
    }
    if (!allowsClientTool(clientContext, request.params.name)) {
      return forbiddenMcpResponse("This tool is unavailable to this PwrAgent MCP client.");
    }
    let { name, arguments: args } = request.params;
    if (usesAcpCatalogDiscovery(clientContext) && (name === PWRAGENT_TOOL_SEARCH || name === CALL_PWRAGENT_TOOL)) {
      const target = name === CALL_PWRAGENT_TOOL ? readPwrAgentCallTarget(args) : undefined;
      let visible: ReadonlySet<string> | undefined;
      const discovery = name === PWRAGENT_TOOL_SEARCH
        ? { restrictSearch: (names: readonly string[]) => { visible = new Set(names); } }
        : target && { targetName: target.name };
      const denial = await this.toolPermissionDenial(callContext, name, args, undefined, discovery);
      if (denial) return denial;
      if (!(await this.resolveAcpDiscoveryTools(clientContext)).some((tool) => tool.name === name)) {
        return forbiddenMcpResponse("This client may not call the requested PwrAgent discovery tool.");
      }
      if (name === PWRAGENT_TOOL_SEARCH) {
        const catalog = await this.resolveMcpTools(clientContext);
        if (isAuthorized?.() === false) return forbiddenMcpResponse("The MCP registration has ended.");
        const scoped = visible ? catalog.filter(tool => visible?.has(tool.name)) : catalog;
        return toMcpToolResponse(searchPwrAgentMcpTools(modern ? scoped.map(withMcpReceiptKey) : scoped, args ?? {}));
      }
      if (name === CALL_PWRAGENT_TOOL) {
        if (!target) {
          return invalidMcpArguments("Provide a toolName and an arguments object.");
        }
        const legacyCompat = target.name === "resource_checkout_wait"
          && allowsClientTool(clientContext, target.name)
          && await this.isToolAdvertised(target.name, clientContext);
        if (!legacyCompat && !await this.resolveMcpTool(clientContext, target.name)) {
          return target.name === CREATE_JOB_MONITOR && allowsClientTool(clientContext, target.name)
            ? forbiddenMcpResponse("Job Monitor creation is unavailable for this thread.")
            : unsupportedMcpTool();
        }
        ({ name, args } = target);
      }
    } else if (clientContext.stdioFallback && ORIENTED_PWRAGENT_TOOLS.has(name)) {
      return unsupportedMcpTool();
    }
    const catalogs = await this.options.resolveCatalogs(clientContext, name === FILE_OUTLINE ? FILE_OUTLINE : undefined);
    const catalog = catalogs.find((candidate) =>
      candidate.router.acceptsMcpToolCall({
        tool: name,
      }),
    );
    if (!catalog) {
      if (modern) {
        const { McpError, ErrorCode } = loadedMcpTypes();
        throw new McpError(ErrorCode.InvalidParams, "Unknown PwrAgent tool.");
      }
      return unsupportedMcpTool();
    }
    const needsReceipt = MCP_TOOLS_REQUIRING_RECEIPT.has(name);
    const meta = request.params._meta;
    const metaHasKey = meta !== undefined && Object.hasOwn(meta, MCP_IDEMPOTENCY_KEY);
    const metaKey = metaHasKey ? meta[MCP_IDEMPOTENCY_KEY] : undefined;
    let argHasKey = false;
    let argKey: unknown;
    if (modern && needsReceipt && args && Object.hasOwn(args, "idempotencyKey")) {
      const { idempotencyKey, ...toolArgs } = args;
      args = toolArgs;
      argHasKey = true;
      argKey = idempotencyKey;
    }
    const denial = await this.toolPermissionDenial(callContext, name, args, catalog.id);
    if (denial) return denial;
    // A message redirected by operator policy uses the call ID to identify
    // its To-do card. Unkeyed messages remain independent sends.
    const retryKey = resolveMcpRetryKey({
      modern,
      supportsRetryKey: needsReceipt || name === "send_message_to_thread",
      metaHasKey,
      metaKey,
      argHasKey,
      argKey,
    });
    if (retryKey.kind === "conflict") {
      return invalidMcpArguments("idempotencyKey conflicts with the MCP request metadata.");
    }
    if (modern && needsReceipt && args && Object.hasOwn(args, "_meta")) {
      return invalidMcpArguments(`Invalid arguments for ${name}: pass idempotencyKey directly in the tool arguments without _meta.`);
    }
    // Validate the authorized operation after removing the transport key.
    // A client can skip local validation, and normalization can drop unknown
    // fields before the owner compares a retry with its original operation.
    if ((modern && needsReceipt) || retryKey.kind === "invalid") {
      const [tool] = catalog.router.buildMcpTools(new Set([name]));
      if (tool) {
        const validate = await prepareJsonSchemaValidator(tool.inputSchema);
        const problem = validate(args ?? {});
        if (problem) return invalidMcpArguments(`Invalid arguments for ${name}: ${problem}`);
      }
    }
    if (retryKey.kind === "invalid") {
      const field = `params._meta["${MCP_IDEMPOTENCY_KEY}"]`;
      return forbiddenMcpResponse(
        `Pass a unique nonblank string of up to 256 characters in ${needsReceipt ? "the idempotencyKey argument or " : ""}${field}. Reuse it only to retry the same operation.`,
      );
    }
    if (!modern && !sessionNonce && needsReceipt) {
      return forbiddenMcpResponse(
        "This tool requires an MCP session to prevent duplicate mutations. Initialize the connection and send the returned Mcp-Session-Id header.",
      );
    }
    // Authorization can outlive its turn. Never attach an admitted action
    // or its receipt to a later turn on the same long-lived connection.
    if (modern) {
      const active = await this.options.resolveCallContext(clientContext);
      if (active?.turnId !== callContext.turnId || active.threadId !== callContext.threadId || active.backend !== callContext.backend) {
        return forbiddenMcpResponse("The active turn changed during this MCP request.");
      }
    }
    if (isAuthorized?.() === false || (modern && this.contextsByToken.get(token) !== clientContext)) {
      return forbiddenMcpResponse("The MCP registration has ended.");
    }
    const cancelOnDisconnect = modern || name === EMBEDDINGS_EMBED_TOOL || name === "resource_checkout_acquire"
      || isManagedStdioGatewayTool(clientContext, name) || (clientContext.stdioFallback && name === HANDOFF_TASK);
    const signal = cancelOnDisconnect ? stopped : extra.signal;
    signal.throwIfAborted();
    // Modern request IDs are reusable after a reply. Use an explicit
    // application key when supplied, or a fresh UUID for an unkeyed call.
    let callId: string;
    if (retryKey.kind === "key") {
      callId = createHmac("sha256", this.sessionSigningKey)
        .update(JSON.stringify([token, callContext.threadId, callContext.turnId, name, retryKey.key])).digest("base64url");
    } else if (!modern && sessionNonce) {
      callId = createHash("sha256").update(JSON.stringify([sessionNonce, callContext.turnId, extra.requestId])).digest("base64url");
    } else {
      callId = randomUUID();
    }
    const result = await catalog.router.handleMcpToolCall({
      backend: callContext.backend,
      threadId: callContext.threadId,
      turnId: callContext.turnId,
      callId,
      tool: name,
      args,
      signal,
      responseFlushed: extra.responseFlushed,
      ...(reportMcpProgress ? { reportMcpProgress } : {}),
      ...(reportProgress ? { reportProgress } : {}),
    });
    if (callContext.backend === "codex") {
      try {
        this.options.onCodexToolResult?.({ threadId: callContext.threadId, tool: name, arguments: args, result });
      } catch (error) {
        agentToolMcpLog.warn("MCP tool result listener failed", { error: String(error) });
      }
    }
    try {
      // Resolve after dispatch using the original turn identity. A reminder
      // can only ride this response; it must never enqueue another turn.
      const reminder = await this.options.resolveToolResultReminder?.(callContext);
      if (reminder) {
        return { ...result, content: [...result.content, { type: "text", text: reminder }] };
      }
    } catch (error) {
      agentToolMcpLog.warn("MCP tool result reminder failed open", { error: String(error) });
    }
    return result;
  }

  private signSession(nonce: string, token: string): string {
    return createHmac("sha256", this.sessionSigningKey).update(`${nonce}.${token}`).digest("base64url");
  }

  private createSession(token: string): string {
    const nonce = randomUUID();
    return `${nonce}.${this.signSession(nonce, token)}`;
  }

  private verifySession(sessionId: string, token: string): string | undefined {
    const match = /^([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/u.exec(sessionId);
    if (!match) return undefined;
    const [, nonce, signature] = match;
    return timingSafeEqual(Buffer.from(signature), Buffer.from(this.signSession(nonce, token))) ? nonce : undefined;
  }

  /** Resolve each name to one live, advertised router. Keep the binding
   * through validation and dispatch, never search again by unqualified name. */
  private async scriptOperations(context: ResolvedAgentToolMcpCallContext, names?: string[]) {
    const only = names && new Set(names);
    const bindings = new Map<string, { tool: AgentMcpTool; catalog: AgentToolMcpCatalog } | null>();
    const catalogs = await this.options.resolveCatalogs(context);
    for (const catalog of catalogs) {
      for (const tool of catalog.router.buildMcpTools(only)) {
        const { name } = tool;
        bindings.set(name, bindings.has(name) || catalog.scriptEnabled === false
          || !catalog.router.scriptAvailable(name) ? null : { catalog, tool });
      }
    }
    // Hidden compatibility definitions are known, but never eligible.
    for (const name of names ?? []) {
      if (!bindings.has(name) && (catalogs.some(c => c.router.acceptsMcpToolCall({ tool: name }))
        || FORGE_READ_OPERATIONS.some(operation => operation === name)
        || FORGE_PR_TOOL_OPERATIONS.some(operation => operation === name))) bindings.set(name, null);
    }
    return bindings;
  }

  private async scriptAuthorized(
    context: ResolvedAgentToolMcpCallContext, catalog: AgentToolMcpCatalog, name: string, args?: Record<string, unknown>,
  ) {
    return Boolean(this.options.authorizeToolCall && allowsClientTool(context, name)
      && await this.isToolAdvertised(name, context)
      && !await this.toolPermissionDenial(context, name, args, catalog.id));
  }

  // Desktop authoring has no live turn. Use only local definitions and
  // advertisement policy here. Dispatch still checks each call independently.
  async desktopScriptTools(context: ResolvedAgentToolMcpCallContext, names?: string[]) {
    const tools: AgentMcpTool[] = [];
    for (const [name, binding] of await this.scriptOperations(context, names)) {
      if (binding && scriptOperationSupported(name) && await this.isToolAdvertised(name, context)) {
        tools.push(binding.tool);
      }
    }
    return tools;
  }

  async scriptCatalog(context: ResolvedAgentToolMcpCallContext, names?: string[]) {
    if (!this.options.authorizeToolCall || !this.options.discoverScriptTools) throw new ScriptToolError("CAPABILITY_DENIED");
    const bindings = await this.scriptOperations(context, names);
    const entries = [];
    for (const [name, binding] of bindings) {
      if (binding && scriptOperationSupported(name) && allowsClientTool(context, name)
        // The owner projects the retained lifecycle grant with the rest of the catalog.
        && (name === "manage_pwragent" || await this.isToolAdvertised(name, context))) {
        entries.push({ tool: name, catalogId: binding.catalog.id });
      }
    }
    const { visible, executionMode } = await this.options.discoverScriptTools(context, entries);
    const tools = entries.filter(entry => visible.has(entry.tool) && scriptOperationAllowed(entry.tool, executionMode))
      .map(entry => bindings.get(entry.tool)!.tool);
    return { ...describeScriptSdk(tools, names), effective: { executionMode } };
  }

  /** In-process owner call. The script cannot supply any field of the caller envelope. */
  async callFromScript(
    caller: ResolvedAgentToolMcpCallContext & Pick<ScriptPolicy, "scriptRouting">,
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    policy?: ScriptPolicy,
    checkAccess?: () => Promise<boolean>,
  ): Promise<unknown> {
    signal.throwIfAborted();
    // A journaled workflow handoff carries its owner's routing context.
    // Keep it out of both the guest arguments and the authorization identity.
    const { scriptRouting, ...context } = caller;
    const binding = (await this.scriptOperations(context, [name])).get(name);
    if (binding === undefined) throw new ScriptToolError("UNKNOWN_OPERATION");
    if (!binding || (policy && !scriptOperationSupported(name))) throw new ScriptToolError("CAPABILITY_DENIED");
    const { catalog, tool } = binding;
    const gateway = policy && name === "call_mcp_tool";
    const authorize = async () => {
      if (!await this.scriptAuthorized(context, catalog, name, args)
        || (policy && !scriptDeclared(policy.capabilities, name, args))
        || (checkAccess && !await checkAccess())
        || (gateway && !checkAccess)) throw new ScriptToolError("CAPABILITY_DENIED");
      signal.throwIfAborted();
    };
    const schema = policy && name === "decisions_invoke" ? scriptDecisionSchema(tool.inputSchema) : tool.inputSchema;
    await validateScriptArguments(name, schema, args);
    await authorize();
    const routing = policy?.scriptRouting ?? scriptRouting;
    const load = async () => {
      const response = await catalog.router.handleMcpToolCall({
        ...context, callId: randomUUID(), tool: name, args, signal, source: "script",
        scriptProject: policy?.scriptProject,
        scriptRouting: routing && { ...routing, recheck: async () => {
          await routing.recheck?.();
          await authorize();
        } },
        ...(gateway ? { recheckScriptAccess: authorize } : {}),
      });
      if (response.isError) {
        const code = response.structuredContent?.code;
        if (code === "invalid_arguments" || code === "invalid_input" || code === "invalid_definition" || code === "invalid_image") {
          throw new ScriptToolError("VALIDATION_ERROR");
        }
        if (code === "forbidden" || code === "unavailable" || code === "unsupported_operation") {
          throw new ScriptToolError("CAPABILITY_DENIED");
        }
        const data = response.structuredContent?.data;
        if (!policy && !signal.aborted && workflowRetryTools.includes(name) && data && typeof data === "object"
          && "providerFailure" in data && data.providerFailure === true) throw new WorkflowReadFailed(Date.now());
        throw new Error("Script tool failed: " + name);
      }
      return response.structuredContent ?? response.content;
    };
    // Share only the result. Every read still validates its arguments and current grants.
    return policy?.readThrough ? policy.readThrough(load) : load();
  }

  private async toolPermissionDenial(
    context: ResolvedAgentToolMcpCallContext,
    name: string,
    args: unknown,
    catalogId?: AgentToolMcpAuthorization["catalogId"],
    discovery?: AgentToolMcpAuthorization["discovery"],
  ): Promise<AgentMcpToolCallResponse | undefined> {
    const denied = await this.options.authorizeToolCall?.({ ...context, catalogId, tool: name, arguments: args, discovery });
    return denied ? forbiddenMcpResponse(agentToolPermissionDeniedMessage(name, denied)) : undefined;
  }

  private async isToolAdvertised(name: string, context: AgentToolMcpClientContext): Promise<boolean> {
    return (await this.options.isToolAdvertised?.(name, context)) ?? true;
  }

  private async resolveAcpDiscoveryTools(
    context: AgentToolMcpClientContext,
    catalog?: readonly AgentMcpTool[],
  ): Promise<AgentMcpTool[]> {
    if (!usesAcpCatalogDiscovery(context)) return [];
    // Managed HTTP gateways need discovery even when no workflow tools are enabled.
    const gateway = usesManagedAcpHttpCatalog(context);
    if (!gateway) {
      const candidates = catalog ?? await this.resolveMcpTools(context, ORIENTED_PWRAGENT_TOOLS);
      if (!candidates.some(({ name }) => name === HANDOFF_TASK || name === CREATE_JOB_MONITOR || name === FILE_OUTLINE || name === SETUP_DISCOVER)) return [];
    }
    const tools: AgentMcpTool[] = [];
    for (const tool of ACP_MCP_TOOL_DISCOVERY) {
      if (await this.isToolAdvertised(tool.name, context)) tools.push(tool);
    }
    if (gateway && context.backend === "acp:antigravity") return tools;
    return canDeferAcpTools(tools) ? tools : [];
  }

  private capabilityOrientation(
    context: AgentToolMcpClientContext,
    catalog: readonly AgentMcpTool[],
    discoveryTools: readonly AgentMcpTool[],
    skills?: string,
  ): string | undefined {
    const search = canDeferAcpTools(discoveryTools);
    if (context.managedReview || context.taskMonitor || (context.stdioFallback && !search)) return undefined;
    return buildPwrAgentCapabilityOrientation(
      (name) => catalog.some((tool) => tool.name === name),
      context.backend === "claude" ? "claude" : context.backend === "codex" ? "codex" : search ? "acp" : "acpDirect",
      skills,
    );
  }

  /** One line where the harness loaded the bundled skills, else where each one is. */
  private async skillIndex(
    context: AgentToolMcpClientContext,
    delivery: PwrAgentSkillDelivery = loadsPwrAgentSkillsNatively(context.backend) ? "native" : "listed",
  ): Promise<string | undefined> {
    if (context.managedReview || context.taskMonitor || delivery === "none") return undefined;
    if (delivery === "native") return PWRAGENT_NATIVE_SKILLS_LINE;
    try {
      const root = await this.options.resolveBundledSkillRoot?.();
      return root ? buildPwrAgentSkillListing(root) : undefined;
    } catch (error) {
      agentToolMcpLog.warn("could not write bundled skills for an agent listing", { error: String(error) });
      return undefined;
    }
  }

  /** One tool in the full allowed catalog, without checking the others. */
  private async resolveMcpTool(context: AgentToolMcpClientContext, name: string): Promise<AgentMcpTool | undefined> {
    if (!allowsClientTool(context, name)) return undefined;
    const scope = name === FILE_OUTLINE ? FILE_OUTLINE : name === READ_TOOL_GUIDE ? "orientation" : undefined;
    const catalogs = await this.options.resolveCatalogs(context, scope);
    const only = new Set([name]);
    const matches = catalogs
      .flatMap((catalog) => catalog.router.buildMcpTools(only));
    if (matches.length !== 1) return undefined;
    if (!await this.isToolAdvertised(name, context)) return undefined;
    return matches[0];
  }

  private async resolveMcpTools(context: AgentToolMcpClientContext, only?: ReadonlySet<string>): Promise<AgentMcpTool[]> {
    const toolsByName = new Map<string, AgentMcpTool>();
    for (const catalog of await this.options.resolveCatalogs(context, only ? "orientation" : undefined)) {
      for (const tool of catalog.router.buildMcpTools(only)) {
        if (!allowsClientTool(context, tool.name)) continue;
        if (!await this.isToolAdvertised(tool.name, context)) continue;
        if (toolsByName.has(tool.name)) {
          throw new Error(`Duplicate PwrAgent MCP tool name: ${tool.name}`);
        }
        toolsByName.set(tool.name, tool);
      }
    }
    return [...toolsByName.values()].sort((left, right) =>
      left.name.localeCompare(right.name),
    );
  }

  private async handleHttpRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const requestUrl = new URL(
      request.url ?? "/",
      `http://${LOOPBACK_HOST}:${this.port}`,
    );
    const sessionRegistration = requestUrl.pathname === SCOPED_MCP_PATH;
    if (requestUrl.pathname !== MCP_PATH && !sessionRegistration) {
      writeJsonResponse(response, 404, {
        error: "Not found.",
      });
      return;
    }
    const expectedHost = `${LOOPBACK_HOST}:${this.port}`;
    if (request.headers.host !== expectedHost) {
      writeJsonResponse(response, 403, {
        error: "Invalid Host header.",
      });
      return;
    }
    if (!isAllowedOrigin(request.headers.origin)) {
      writeJsonResponse(response, 403, {
        error: "Invalid Origin header.",
      });
      return;
    }
    const token = readBearerToken(request.headers.authorization);
    const clientContext = token
      && !this.codexStdioTokens.has(token) ? this.contextsByToken.get(token) : undefined;
    if (!token || !clientContext) {
      if (sessionRegistration) {
        // Antigravity stops advertising a retired HTTP client after a 404.
        writeJsonResponse(response, 404, { error: "Not found." });
        return;
      }
      response.setHeader("WWW-Authenticate", 'Bearer realm="pwragent-mcp"');
      writeJsonResponse(response, 401, {
        error: "Unauthorized.",
      });
      return;
    }
    const flush = createResponseFlush();
    // Capture client cancellation even during catalog resolution, before the
    // response stream exists and its reader can observe the disconnect.
    const disconnect = new AbortController();
    response.once("finish", () => flush.finish());
    response.once("close", () => {
      if (response.writableFinished) return;
      disconnect.abort();
      flush.finish(new Error("MCP client disconnected before acknowledgement."));
    });
    const webResponse = await this.handleMcpProtocolRequest({
      request: await toWebRequest(request, requestUrl, disconnect.signal),
      token,
      clientContext,
      responseFlushed: flush.promise,
    });
    if (!webResponse.body) {
      response.writeHead(
        webResponse.status,
        Object.fromEntries(webResponse.headers.entries()),
      );
      response.end();
      return;
    }
    // The body must be read or cancelled on every path: its end is what
    // closes the request's MCP server.
    const reader = webResponse.body.getReader();
    let finished = false;
    const cancel = () => {
      if (!finished) void reader.cancel().catch(() => undefined);
    };
    response.on("close", cancel);
    const standalone = request.method === "GET";
    if (standalone) this.standaloneStreams.add(cancel);
    try {
      if (response.destroyed || (standalone && this.closed)) cancel();
      response.writeHead(
        webResponse.status,
        Object.fromEntries(webResponse.headers.entries()),
      );
      // Send the headers now: a client times the wait for them, not the call.
      response.flushHeaders();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        response.write(value);
      }
    } catch (error) {
      flush.finish(error instanceof Error ? error : new Error(String(error)));
      cancel();
      throw error;
    } finally {
      finished = true;
      this.standaloneStreams.delete(cancel);
      response.end();
    }
  }
}

/** Inspect POSTs before selecting transport options. The SDK validates the wire body. */
async function readMcpRequestBody(request: Request): Promise<unknown> {
  if (request.method !== "POST") return undefined;
  try {
    return await request.clone().json();
  } catch {
    return undefined;
  }
}

/** The same stream, calling `close` once it ends or its reader cancels, and
 * `onCancel` when its reader cancels. */
function closeWhenDone(
  body: ReadableStream<Uint8Array>,
  close: () => Promise<void>,
  onCancel: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let closed = false;
  const closeOnce = () => {
    if (closed) return;
    closed = true;
    void close();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          closeOnce();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        controller.error(error);
        onCancel();
        closeOnce();
      }
    },
    async cancel(reason) {
      onCancel();
      await reader.cancel(reason).catch(() => undefined);
      closeOnce();
    },
  });
}

function rejectSkillCursor(cursor: unknown): void {
  if (cursor !== undefined) {
    // Runs inside a request handler, after the SDK has loaded.
    const { ErrorCode, McpError } = loadedMcpTypes();
    throw new McpError(ErrorCode.InvalidParams, "Invalid cursor.");
  }
}

function forbiddenMcpResponse(message: string): AgentMcpToolCallResponse {
  return toMcpToolResponse(
    agentToolFailure({
      code: "forbidden",
      message,
    }),
  );
}

function invalidMcpArguments(message: string): AgentMcpToolCallResponse {
  return toMcpToolResponse(agentToolFailure({ code: "invalid_arguments", message }));
}

function unsupportedMcpTool(): AgentMcpToolCallResponse {
  return toMcpToolResponse(agentToolFailure({
    code: "unsupported_operation",
    message: "Unsupported PwrAgent MCP tool.",
  }));
}

function allowsClientTool(context: AgentToolMcpClientContext, name: string): boolean {
  if (context.federationPlacementOnly) return FEDERATION_THREAD_PLACEMENT_TOOLS.has(name);
  if (context.checkoutBridge) {
    return RESOURCE_CHECKOUT_TOOL_NAMES.some(tool => tool === name)
      || (context.checkoutBridge === "checkouts_and_placement" && FEDERATION_THREAD_PLACEMENT_TOOLS.has(name));
  }
  return !context.stdioFallback || name === "agent_memory" || name === "list_reviews"
    || (context.taskMonitor && (name === "inject_progress" || name === "complete_monitoring"))
    || (usesAcpCatalogDiscovery(context) && (
      ORIENTED_PWRAGENT_TOOLS.has(name) || name === PWRAGENT_TOOL_SEARCH || name === CALL_PWRAGENT_TOOL
    ))
    || isManagedStdioGatewayTool(context, name);
}

function isManagedStdioGatewayTool(context: AgentToolMcpClientContext, name: string): boolean {
  return usesManagedAcpConnectionGateway(context.backend) && context.stdioFallback === "managed-connections"
    && (name === "search_mcp_tools" || name === "call_mcp_tool" || name === "read_mcp_context");
}

function usesAcpCatalogDiscovery(context: AgentToolMcpClientContext): boolean {
  return context.backend.startsWith("acp:") && !context.managedReview && !context.taskMonitor;
}

function usesManagedAcpHttpCatalog(context: AgentToolMcpClientContext): boolean {
  return usesManagedAcpConnectionGateway(context.backend) && !context.stdioFallback;
}

function directAcpTool(context: AgentToolMcpClientContext, name: string): boolean {
  if (!usesManagedAcpHttpCatalog(context)) return !ORIENTED_PWRAGENT_TOOLS.has(name);
  // Gemini and Kimi expose the context route returned by search_mcp_tools directly.
  // Antigravity lazy-loads listed MCP tools on demand, so its hottest tools are
  // listed directly to avoid double-deferral via tool_search + call_pwragent_tool.
  return ACP_GATEWAY_DIRECT_MCP_TOOLS.has(name)
    || (context.backend === "acp:antigravity" && ANTIGRAVITY_HOT_DIRECT_MCP_TOOLS.has(name))
    || (context.backend !== "acp:antigravity" && name === "read_mcp_context");
}

function canDeferAcpTools(discoveryTools: readonly AgentMcpTool[]): boolean {
  return discoveryTools.some(({ name }) => name === PWRAGENT_TOOL_SEARCH)
    && discoveryTools.some(({ name }) => name === CALL_PWRAGENT_TOOL);
}

function boundThreadKey(
  context: AgentToolMcpClientContext,
  threadId: string,
  transport: "http" | "stdio",
): string {
  return JSON.stringify([
    transport,
    context.backend,
    threadId,
    context.stdioFallback ?? false,
    context.managedReview === true,
    context.taskMonitor === true,
    context.federationPlacementOnly === true,
    context.checkoutBridge,
  ]);
}

function readBearerToken(value: string | undefined): string | undefined {
  const match = /^Bearer ([A-Za-z0-9_-]+)$/u.exec(value ?? "");
  return match?.[1];
}

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) {
    return true;
  }
  try {
    const hostname = new URL(origin).hostname;
    return (
      hostname === "127.0.0.1"
      || hostname === "localhost"
      || hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function writeJsonResponse(
  response: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  response.writeHead(statusCode, {
    "Content-Type": "application/json",
  });
  response.end(JSON.stringify(body));
}

async function toWebRequest(
  request: IncomingMessage,
  url: URL,
  signal?: AbortSignal,
): Promise<Request> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(name, item);
      }
    } else if (value !== undefined) {
      headers.set(name, value);
    }
  }
  const method = request.method ?? "GET";
  const body =
    method === "GET" || method === "HEAD"
      ? undefined
      : await readRequestBody(request);
  return new Request(url, {
    method,
    headers,
    body: body?.toString("utf8"),
    signal,
  });
}

async function readRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > PWRAGENT_MCP_HTTP_MAX_REQUEST_BYTES) {
      throw new Error("MCP request body exceeds the 1 MiB limit.");
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function listenOnLoopback(server: NodeHttpServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const handleError = (error: Error): void => {
      server.off("listening", handleListening);
      reject(error);
    };
    const handleListening = (): void => {
      server.off("error", handleError);
      resolve();
    };
    server.once("error", handleError);
    server.once("listening", handleListening);
    server.listen(0, LOOPBACK_HOST);
  });
}
