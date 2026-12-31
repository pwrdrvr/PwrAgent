import { ScriptToolError } from "@pwragent/shared/script-tools";
import { McpToolReauthorized } from "./mcp-connection-rpc-client";
import { usesManagedAcpConnectionGateway } from "../acp/acp-agent-capabilities";
import type { CallToolResult, ElicitRequestParams, Tool } from "@modelcontextprotocol/sdk/types.js";
import type { AgentToolCallContext } from "../agent-tools/agent-tool-definition";
import type { McpConnectionGatewayService } from "./mcp-connection-gateway-service";
import { eventDiscoveryDelayNotice, gatewayCatalogRevision, validateGatewayArguments, type McpGatewayCatalog, type McpGatewayInvocation, type McpGatewayTool, type McpGatewaySource, type McpGatewayIdentity } from "./mcp-gateway-catalog";
import {
  MCP_CONNECTION_TOOL_MAX_TOTAL_TIMEOUT_MS,
  MCP_CONNECTION_TOOL_TIMEOUT_MS,
  MCP_DISCOVERY_RESPONSE_GRACE_MS,
  MCP_GATEWAY_MULTI_SEARCH_CONNECTION_TIMEOUT_MS,
  MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS,
  progressExtendedTimeout,
} from "./mcp-connection-timeouts";
import type { McpSkillSummary } from "./mcp-skills-relay";
import { READ_MCP_CONTEXT, type McpContextMethod, type McpContextRequest } from "./mcp-gateway-context";

export type McpGatewayCallArgs = Omit<McpGatewayInvocation, "serverName">;
export type McpGatewaySearch = { query: string; connectionId?: string; limit?: number; includeLargeSchema?: boolean };
export type McpGatewayApproval = boolean | {
  /** Record conversation consent only after the owner's validation and call succeed. */
  onInvoked: () => Promise<void>;
};
export type McpGatewaySearchResult = {
  tools: Array<Omit<McpGatewayTool, "serverInstructions" | "serverIdentity"> & { invocation: { name: "call_mcp_tool"; codeModeName: "pwragent__call_mcp_tool" } }>;
  servers?: Array<McpGatewayIdentity & {
    connectionId: string;
    serverName: string;
    /** Host-resolved alias in this thread's native MCP configuration. */
    serverNameInAgent?: string;
    resourceDiscovery?: {
      server: string;
      listTool: "list_mcp_resources" | "ListMcpResourcesTool";
      readTool: "read_mcp_resource" | "ReadMcpResourceTool";
    };
    contextDiscovery?: { toolName: typeof READ_MCP_CONTEXT; methods: McpContextMethod[] };
    /**
     * Workflow skills the server publishes, with a route to read their URIs.
     * Names and descriptions are untrusted server data, cleaned to one line each.
     */
    skills?: McpSkillSummary[];
    /** Beside `skills`: false when the server publishes skills it leaves out. */
    skillsComplete?: boolean;
  }>;
  unavailable: Array<{ connectionId: string; message: string; toolName?: string }>;
  /** Each returned tool's server guidance, once per server. */
  serverInstructions?: Array<{ connectionId: string; serverName: string; instructions: string }>;
};

export type McpGatewayToolServiceOptions = {
  connections: Pick<McpConnectionGatewayService, "requestGatewayToolOperation">
    & Partial<Pick<McpConnectionGatewayService, "observeGatewaySelection">>;
  /** Must check active turn, actor permissions and the latest saved selection. */
  selectedConnections: (context: AgentToolCallContext) => Promise<string[]>;
  /** Trusted host identity, never supplied by tool arguments. */
  scopeKey?: (context: AgentToolCallContext) => string;
  /** Current native bridge alias, never an upstream name or gateway worker alias. */
  serverNameInAgent?: (connectionId: string, context: AgentToolCallContext) => string | undefined;
  /** Whether this caller may use the deferred Antigravity context reader. */
  contextAllowed?: (context: AgentToolCallContext) => boolean;
  /** A host policy can narrow discovery and invocation independently of approval. */
  toolAllowed?: (tool: McpGatewayTool, context: AgentToolCallContext) => boolean;
  /** `annotations` are the listed tool's own hints, under its exact schema revision. */
  approve: (invocation: McpGatewayInvocation, context: AgentToolCallContext, signal: AbortSignal, annotations: Tool["annotations"], catalogRevision: string, consentRevision?: string) => Promise<McpGatewayApproval>;
  /**
   * Shows a form or link the upstream server sends while an approved call
   * runs, and resolves with the person's answer. Separate from `approve`:
   * approving the invocation never answers the server's own form. Absent,
   * forms and links fail closed.
   */
  elicit?: (request: ElicitRequestParams, source: Pick<McpGatewayInvocation, "serverName">, context: AgentToolCallContext, signal: AbortSignal) => Promise<unknown>;
};

/** Exact schemas are indivisible, so a result that would pass this drops a tool instead. */
const MAX_SEARCH_RESULT_BYTES = 24_000;
export const MCP_GATEWAY_SEARCH_QUERY_MAX_LENGTH = 500;
const MAX_INVOCATION_BYTES = 16_000;
// Leave ample room for the MCP HTTP and broker RPC envelopes (1 MiB each).
const MAX_ACP_GATEWAY_PAYLOAD_BYTES = 64_000;

/**
 * The connections that fail during a search take at most this much of the
 * result, so their errors cannot crowd out every tool. Sixty-four failures
 * with 64-character ids fit in their short form.
 */
const MAX_CONNECTION_ERROR_BYTES = 10_000;

/** What a failed connection says once its own error no longer fits. */
const CONNECTION_ERROR_OMITTED = "Unavailable. Search this connectionId alone for the error.";

/** A display-only tool name can be abbreviated. A retry query must stay exact. */
const MAX_NOTICE_PREVIEW_CHARS = 128;

/**
 * A search returns at most this many tools, the tool contract's own limit.
 * The budget's room for notices assumes no more.
 */
const MAX_SEARCH_LIMIT = 5;

type McpGatewayUnavailable = McpGatewaySearchResult["unavailable"][number];

/** What a search says about a tool whose exact schema the result has no room for. */
function schemaBudgetNotice(tool: McpGatewaySource, gatewayOnly: boolean, includeLargeSchema: boolean): McpGatewayUnavailable {
  const { connectionId, toolName } = tool;
  if (gatewayOnly && !includeLargeSchema && toolName.length > 0
    && toolName.length <= MCP_GATEWAY_SEARCH_QUERY_MAX_LENGTH && toolName === toolName.trim()) {
    return {
      connectionId, toolName,
      message: "The exact schema exceeds this result's size budget. Search with this connectionId, toolName as query, and includeLargeSchema: true.",
    };
  }
  // Counted in code points, so a cut never leaves half a surrogate pair.
  const characters = Array.from(toolName);
  const longName = characters.length > MAX_NOTICE_PREVIEW_CHARS;
  const name = longName ? `${characters.slice(0, MAX_NOTICE_PREVIEW_CHARS - 1).join("")}…` : toolName;
  if (gatewayOnly) {
    const guidance = includeLargeSchema
      ? "The exact schema cannot be delivered through this gateway."
      : "This tool name cannot be used as an exact search query.";
    return {
      connectionId,
      message: `The exact schema for ${name} exceeds this result's size budget. ${guidance}`,
    };
  }
  const query = longName ? "Search part of its name with this connectionId alone," : "Search its exact name alone";
  return {
    connectionId: tool.connectionId,
    message: `The exact schema for ${name} exceeds this result's size budget. ${query} or use native MCP invocation.`,
  };
}

/**
 * Fits the failed connections' entries into `room` bytes of JSON, in order.
 * Every failed connection keeps an entry. Its own error stays while it fits
 * beside the short form of every entry after it; otherwise the entry says
 * only that the connection is unavailable.
 */
function fitConnectionErrors(entries: McpGatewayUnavailable[], room: number): McpGatewayUnavailable[] {
  const short = entries.map(({ connectionId, toolName }) => toolName
    ? { connectionId, toolName, message: "Unavailable." }
    : { connectionId, message: CONNECTION_ERROR_OMITTED });
  // Full retry names can leave less room than the ordinary short errors need.
  const omitted = Buffer.byteLength(JSON.stringify(short)) <= room
    ? short
    : short.map((entry) => ({ ...entry, message: "Unavailable." }));
  const omittedBytes = omitted.map((entry) => Buffer.byteLength(JSON.stringify(entry)));
  // Every later entry in its short form, with the comma before it.
  let laterBytes = omittedBytes.reduce((sum, bytes) => sum + bytes + 1, 0);
  // "[]" is the empty list's own two bytes.
  let bytes = 2;
  const result: McpGatewayUnavailable[] = [];
  for (const [index, entry] of entries.entries()) {
    laterBytes -= omittedBytes[index] + 1;
    const comma = result.length > 0 ? 1 : 0;
    // An optional Events hint must never become a connection failure.
    // Preserve actual failures and exact schema retry names first.
    if (entry.toolName && bytes + comma + omittedBytes[index] + laterBytes > room) continue;
    const full = Buffer.byteLength(JSON.stringify(entry));
    const fitted = bytes + comma + full + laterBytes <= room ? entry : omitted[index];
    bytes += comma + (fitted === entry ? full : omittedBytes[index]);
    result.push(fitted);
  }
  return result;
}

type McpGatewaySearchServer = NonNullable<McpGatewaySearchResult["servers"]>[number];

function serverEntry(
  connectionId: string,
  serverName: string,
  identity: McpGatewayIdentity | undefined,
  serverNameInAgent: string | undefined,
  resourceTools: Pick<NonNullable<McpGatewaySearchServer["resourceDiscovery"]>, "listTool" | "readTool"> | undefined,
  contextMethods?: McpContextMethod[],
): McpGatewaySearchServer {
  return {
    ...identity, connectionId, serverName,
    ...(serverNameInAgent ? {
      serverNameInAgent,
      ...(resourceTools ? { resourceDiscovery: { server: serverNameInAgent, ...resourceTools } } : {}),
    } : {}),
    ...(contextMethods?.length ? { contextDiscovery: { toolName: READ_MCP_CONTEXT, methods: contextMethods } } : {}),
  };
}

/** No disk catalog. Every invocation revalidates
 * its current source on the owner broker after scoped approval has completed.
 */
export class McpGatewayToolService {
  private readonly running = new Set<{ context: AgentToolCallContext; controller: AbortController }>();

  constructor(private readonly options: McpGatewayToolServiceOptions) {}

  cancel(backend?: string, threadId?: string, turnId?: string): void {
    for (const entry of this.running) {
      if ((!backend || entry.context.backend === backend)
        && (!threadId || entry.context.threadId === threadId)
        && (!turnId || entry.context.turnId === turnId)) {
        entry.controller.abort(new DOMException("MCP gateway call cancelled.", "AbortError"));
      }
    }
  }

  async search(args: McpGatewaySearch, context: AgentToolCallContext): Promise<McpGatewaySearchResult> {
    const gatewayOnly = usesManagedAcpConnectionGateway(context.backend);
    const includeLargeSchema = args.includeLargeSchema === true;
    if (includeLargeSchema && (!gatewayOnly || !args.connectionId)) {
      throw new Error("includeLargeSchema requires an ACP managed MCP gateway and a connectionId. Set query to the exact tool name.");
    }
    const resultBudget = includeLargeSchema ? MAX_ACP_GATEWAY_PAYLOAD_BYTES : MAX_SEARCH_RESULT_BYTES;
    return await this.run(context, MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS, async (signal, deadlineAt) => {
      const selected = await this.readSelection(args.connectionId, context, signal);
      if (args.connectionId && !selected.includes(args.connectionId)) throw new Error("This connection is not selected for the calling thread.");
      const ids = args.connectionId ? [args.connectionId] : [...new Set(selected)];
      if (ids.length > 64) throw new Error("Specify a connectionId when searching more than 64 selected connections.");
      const candidates: McpGatewayTool[] = [];
      const identities = new Map<string, McpGatewayIdentity>();
      const instructions = new Map<string, { serverName: string; instructions: string }>();
      const skills = new Map<string, NonNullable<McpGatewayCatalog["serverSkills"]>>();
      const serverNames = new Map<string, string>();
      const contextMethods = new Map<string, McpContextMethod[]>();
      const readsContext = this.canReadContext(context);
      /** Connections with at least one tool, before host policy narrows them. */
      const listsTools = new Set<string>();
      const permittedToolConnections = new Set<string>();
      let candidateBytes = 0;
      const unavailable: McpGatewaySearchResult["unavailable"] = [];
      const terms = args.query.toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean);
      const eventTool = terms.find((term) => term === "pwragent_events_list" || term === "pwragent_events_poll");
      const asksForEvents = Boolean(eventTool) || terms.includes("events") || terms.includes("event");
      const eventOutcomes = new Map<string, NonNullable<McpGatewayCatalog["eventDiscovery"]>>();
      const resourceTools = context.backend === "codex"
        ? { listTool: "list_mcp_resources" as const, readTool: "read_mcp_resource" as const }
        : context.backend === "claude"
          ? { listTool: "ListMcpResourcesTool" as const, readTool: "ReadMcpResourceTool" as const }
          : undefined;
      const perConnectionTimeoutMs = !args.connectionId && ids.length > 1
        ? MCP_GATEWAY_MULTI_SEARCH_CONNECTION_TIMEOUT_MS
        : MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS;
      const boundPerConnection = perConnectionTimeoutMs < MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS;
      // Bounded fan-out; one slow server must not consume every socket.
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(4, ids.length) }, async () => {
        while (next < ids.length) {
          const connectionId = ids[next++];
          let connectionTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            await this.requireSelected(connectionId, context, signal);
            const now = Date.now();
            const connectionDeadlineAt = boundPerConnection
              ? Math.min(deadlineAt, now + perConnectionTimeoutMs)
              : deadlineAt;
            let connectionSignal = signal;
            if (boundPerConnection) {
              const remainingMs = Math.max(0, connectionDeadlineAt - now);
              const cappedByMultiSearch = now + perConnectionTimeoutMs <= deadlineAt;
              const controller = new AbortController();
              const timeoutMs = Math.max(1, remainingMs + MCP_DISCOVERY_RESPONSE_GRACE_MS);
              connectionTimer = setTimeout(() => {
                controller.abort(new DOMException(
                  cappedByMultiSearch
                    ? `Discovery timed out after ${Math.round(perConnectionTimeoutMs / 1_000)}s during multi-connection search. Specify connectionId to search with the full timeout.`
                    : "Discovery deadline expired during search.",
                  "TimeoutError",
                ));
              }, timeoutMs);
              connectionTimer.unref();
              connectionSignal = AbortSignal.any([signal, controller.signal]);
            }
            const listed = await this.options.connections.requestGatewayToolOperation({
              connectionId, scopeKey: this.scopeKey(context), operation: "gateway/tools/list",
              signal: connectionSignal, deadlineAt: connectionDeadlineAt,
              onSignInRequired: this.signInElicitation(connectionId, context, connectionSignal),
              // A skill is a resource, so only a backend with a resource reader asks.
              ...(resourceTools || readsContext ? { skills: true } : asksForEvents ? { eventDiscovery: true } : {}),
              ...(readsContext ? { contextOnToolListError: true } : {}),
            }) as McpGatewayTool[] | McpGatewayCatalog;
            await this.requireSelected(connectionId, context, signal);
            const bytes = Buffer.byteLength(JSON.stringify(listed));
            if (candidateBytes + bytes > 8 * 1024 * 1024) throw new Error("Search a specific connectionId to stay within the catalog memory budget.");
            candidateBytes += bytes;
            // An owner that predates the envelope answers with the bare list.
            const tools = Array.isArray(listed) ? listed : listed.tools;
            if (!Array.isArray(listed)) {
              serverNames.set(connectionId, listed.serverName);
              if (listed.serverIdentity) identities.set(connectionId, listed.serverIdentity);
              if (listed.serverSkills) skills.set(connectionId, listed.serverSkills);
              if (readsContext && listed.contextMethods?.length) contextMethods.set(connectionId, listed.contextMethods);
              if (listed.toolListError) unavailable.push({ connectionId, message: listed.toolListError.slice(0, 180) });
              // A server can have ordinary tools with these names. Never
              // contradict its catalog or report a policy-filtered tool.
              if (asksForEvents && listed.eventDiscovery && !listed.toolListError
                && !tools.some(({ toolName }) => eventTool ? toolName === eventTool
                  : toolName === "pwragent_events_list" || toolName === "pwragent_events_poll")) {
                eventOutcomes.set(connectionId, listed.eventDiscovery);
              }
            }
            if (tools.length > 0) listsTools.add(connectionId);
            for (const { serverInstructions, serverIdentity, ...tool } of tools) {
              if (serverIdentity && !identities.has(connectionId)) identities.set(connectionId, serverIdentity);
              if (!serverNames.has(connectionId)) serverNames.set(connectionId, tool.serverName);
              if (this.options.toolAllowed?.(tool, context) === false) continue;
              if (serverInstructions) {
                instructions.set(connectionId, { serverName: tool.serverName, instructions: serverInstructions });
              }
              candidates.push(tool);
              permittedToolConnections.add(tool.connectionId);
            }
          } catch (error) {
            signal.throwIfAborted();
            unavailable.push({ connectionId, message: (error instanceof Error ? error.message : String(error)).slice(0, 180) });
          } finally {
            clearTimeout(connectionTimer);
          }
        }
      }));
      const current = new Set(await this.readSelection(args.connectionId, context, signal));
      signal.throwIfAborted();
      for (const [connectionId, outcome] of eventOutcomes) {
        if (!current.has(connectionId) || (listsTools.has(connectionId) && !permittedToolConnections.has(connectionId))) continue;
        const message = outcome === "late" ? eventDiscoveryDelayNotice(outcome)
          : outcome === "timed_out" ? "This server did not answer the MCP Events check. Its own tools still work."
          : outcome === "unavailable" ? "This server did not offer MCP Events."
          : outcome === "legacy" ? "This session uses an earlier MCP version without MCP Events." : undefined;
        if (message) unavailable.push({ connectionId, message, toolName: eventTool ?? "pwragent_events_list" });
      }
      const scoreText = (text: string): number => {
        const lower = text.toLowerCase();
        return terms.reduce((sum, term) => sum + (lower.includes(term) ? 1 : 0), 0);
      };
      const skillScore = (skill: McpSkillSummary): number => scoreText(`${skill.name} ${skill.description ?? ""}`);
      const ranked = candidates.filter((tool) => current.has(tool.connectionId)
        && (!includeLargeSchema || tool.toolName === args.query)).map((tool) => {
        const name = tool.toolName.toLowerCase();
        const text = `${tool.serverName} ${name} ${tool.definition.description ?? ""}`.toLowerCase();
        const score = name === args.query.toLowerCase() ? 10_000
          : terms.reduce((sum, term) => sum + (name.includes(term) ? 8 : text.includes(term) ? 1 : 0), 0);
        return { tool, score };
      }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score
        || a.tool.connectionId.localeCompare(b.tool.connectionId) || a.tool.toolName.localeCompare(b.tool.toolName));
      // The tools below start from the failed connections' entries, so those
      // are fitted first, into a share that leaves room for every notice.
      // They are fitted in selection order, not the order the fan-out
      // finished in, so the same failures keep the same errors each search.
      const picked = ranked.slice(0, includeLargeSchema ? 1 : Math.min(args.limit ?? 3, MAX_SEARCH_LIMIT));
      const notices = picked.map(({ tool }) => schemaBudgetNotice(tool, gatewayOnly, includeLargeSchema));
      const selectionOrder = new Map(ids.map((id, index) => [id, index]));
      unavailable.sort((left, right) => selectionOrder.get(left.connectionId)! - selectionOrder.get(right.connectionId)!);
      const errorBudget = Math.min(MAX_CONNECTION_ERROR_BYTES,
        resultBudget - Buffer.byteLength(JSON.stringify({ tools: [], unavailable: notices })));
      const result: McpGatewaySearchResult = { tools: [], unavailable: fitConnectionErrors(unavailable, errorBudget) };
      // A tool turned away adds its notice to `unavailable` after the tools
      // before it were measured, so each admission keeps room for the notice
      // of every candidate still to come, and for the comma before each one
      // that will not be the list's first entry.
      const noticeBytes = notices.map((notice) => Buffer.byteLength(JSON.stringify(notice)));
      let laterNoticeBytes = noticeBytes.reduce((sum, bytes) => sum + bytes, 0);
      for (const [index, { tool }] of picked.entries()) {
        laterNoticeBytes -= noticeBytes[index];
        const later = picked.length - index - 1;
        const reserved = later === 0 ? 0
          : laterNoticeBytes + later - (result.unavailable.length === 0 ? 1 : 0);
        const entry = { ...tool, invocation: { name: "call_mcp_tool" as const, codeModeName: "pwragent__call_mcp_tool" as const } };
        const identity = identities.get(tool.connectionId);
        const serverNameInAgent = this.options.serverNameInAgent?.(tool.connectionId, context);
        let servers = (identity || serverNameInAgent) && !result.servers?.some((entry) => entry.connectionId === tool.connectionId)
          ? [...(result.servers ?? []), serverEntry(tool.connectionId, tool.serverName, identity, serverNameInAgent, resourceTools)]
          : result.servers;
        const guidance = instructions.get(tool.connectionId);
        let serverInstructions = guidance && !result.serverInstructions?.some((entry) => entry.connectionId === tool.connectionId)
          ? [...(result.serverInstructions ?? []), { connectionId: tool.connectionId, ...guidance }]
          : result.serverInstructions;
        // Exact schemas are indivisible. Never return truncated valid-looking JSON.
        const next = { ...result, tools: [...result.tools, entry] };
        const fits = (serverEntries?: typeof servers, instructions?: typeof serverInstructions) =>
          Buffer.byteLength(JSON.stringify({ ...next, servers: serverEntries, serverInstructions: instructions })) + reserved <= resultBudget;
        if (!fits(servers, serverInstructions)) {
          if (!includeLargeSchema || !fits()) {
            result.unavailable.push(notices[index]);
            continue;
          }
          if (!fits(servers)) servers = undefined;
          if (!fits(servers, serverInstructions)) serverInstructions = undefined;
        }
        result.tools.push(entry);
        if (servers) result.servers = servers;
        if (serverInstructions) result.serverInstructions = serverInstructions;
      }
      // Keep the complete tool admission pass independent from optional context
      // metadata, including the space reserved for later tools and notices.
      for (const server of result.servers ?? []) {
        const methods = contextMethods.get(server.connectionId);
        if (!methods) continue;
        server.contextDiscovery = { toolName: READ_MCP_CONTEXT, methods };
        if (Buffer.byteLength(JSON.stringify(result)) > MAX_SEARCH_RESULT_BYTES) delete server.contextDiscovery;
      }
      // Context-only servers can match by name, ID or published skill.
      // A server whose every tool host policy hides stays hidden.
      const toolMatches = new Set(result.tools.map((tool) => tool.connectionId));
      const contextServers = new Set([...skills.keys(), ...contextMethods.keys()]);
      for (const connectionId of [...contextServers].sort((left, right) => left.localeCompare(right))) {
        if (!current.has(connectionId) || result.servers?.some((entry) => entry.connectionId === connectionId)) continue;
        const serverName = serverNames.get(connectionId);
        if (!serverName) continue;
        const methods = contextMethods.get(connectionId);
        const serverNameInAgent = this.options.serverNameInAgent?.(connectionId, context);
        const matchingSkill = skills.get(connectionId)?.skills.some((skill) => skillScore(skill) > 0)
          && (methods?.includes("resources/read") || (resourceTools && serverNameInAgent));
        const matchingContext = methods && (toolMatches.has(connectionId)
          || args.connectionId === connectionId || scoreText(`${serverName} ${connectionId}`) > 0);
        if (!matchingSkill && !matchingContext) continue;
        if (listsTools.has(connectionId) && !permittedToolConnections.has(connectionId)) continue;
        const servers = [...(result.servers ?? []), serverEntry(connectionId, serverName, identities.get(connectionId), serverNameInAgent, resourceTools, methods)];
        if (Buffer.byteLength(JSON.stringify({ ...result, servers })) > MAX_SEARCH_RESULT_BYTES) continue;
        result.servers = servers;
      }
      // Skills go in last, in whatever room the exact schemas left, so they
      // never cost the result a tool. Those matching the query go first.
      for (const server of result.servers ?? []) {
        const published = skills.get(server.connectionId);
        if (!published || (!server.resourceDiscovery && !server.contextDiscovery?.methods.includes("resources/read"))) continue;
        const ranked = published.skills
          .map((skill, index) => ({ skill, index, score: skillScore(skill) }))
          .sort((a, b) => b.score - a.score || a.index - b.index)
          .map(({ skill }) => skill);
        // Measured once with the longer `false`; each skill adds its own JSON
        // and a comma, so the result is never serialized per skill.
        server.skills = [];
        server.skillsComplete = false;
        let bytes = Buffer.byteLength(JSON.stringify(result));
        let complete = published.complete;
        for (const skill of ranked) {
          const size = Buffer.byteLength(JSON.stringify(skill)) + (server.skills.length > 0 ? 1 : 0);
          if (bytes + size > MAX_SEARCH_RESULT_BYTES) {
            complete = false;
            break;
          }
          server.skills.push(skill);
          bytes += size;
        }
        server.skillsComplete = complete;
        if (server.skills.length === 0) {
          delete server.skills;
          delete server.skillsComplete;
        }
      }
      return result;
    });
  }

  async readContext(connectionId: string, request: McpContextRequest, context: AgentToolCallContext): Promise<unknown> {
    if (!this.canReadContext(context)) throw new Error("This thread cannot read managed MCP context through the gateway.");
    return await this.run(context, MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS, async (signal, deadlineAt) => {
      await this.requireSelected(connectionId, context, signal);
      const result = await this.options.connections.requestGatewayToolOperation({
        connectionId, scopeKey: this.scopeKey(context), operation: "gateway/context/read",
        contextRequest: request, signal, deadlineAt,
      });
      await this.requireSelected(connectionId, context, signal);
      return result;
    });
  }

  private canReadContext(context: AgentToolCallContext): boolean {
    return usesManagedAcpConnectionGateway(context.backend) && this.options.contextAllowed?.(context) === true;
  }

  async call(args: McpGatewayCallArgs, context: AgentToolCallContext): Promise<{ source: McpGatewaySource; result: CallToolResult }> {
    const gatewayOnly = usesManagedAcpConnectionGateway(context.backend);
    const limit = gatewayOnly ? MAX_ACP_GATEWAY_PAYLOAD_BYTES : MAX_INVOCATION_BYTES;
    if (Buffer.byteLength(JSON.stringify(args)) > limit) {
      if (context.recheckScriptAccess) throw new ScriptToolError("VALIDATION_ERROR");
      throw new Error(gatewayOnly
        ? `The MCP invocation exceeds the ${limit}-byte gateway size limit. No tool was invoked.`
        : "The MCP invocation exceeds the approval size limit. Use native MCP invocation for larger arguments.");
    }
    // The call's own cap starts after approval, which can take up to one
    // idle timeout, so the outer cap allows for it.
    return await this.run(context, MCP_CONNECTION_TOOL_TIMEOUT_MS, async (signal, _deadlineAt, extend) => {
      try {
        return await this.callWithApproval(args, context, signal, extend, args.schemaRevision);
      } catch (error) {
        if (!(error instanceof McpToolReauthorized)) throw error;
        if (context.recheckScriptAccess) throw new ScriptToolError("CAPABILITY_DENIED");
        return await this.callWithApproval(args, context, signal, extend, error.revision);
      }
    }, MCP_CONNECTION_TOOL_MAX_TOTAL_TIMEOUT_MS + MCP_CONNECTION_TOOL_TIMEOUT_MS + MCP_DISCOVERY_RESPONSE_GRACE_MS);
  }

  private async callWithApproval(
    args: McpGatewayCallArgs,
    context: AgentToolCallContext,
    signal: AbortSignal,
    extend: () => void,
    revision: string,
  ): Promise<{ source: McpGatewaySource; result: CallToolResult }> {
    await this.requireSelected(args.connectionId, context, signal);
    const tools = await this.options.connections.requestGatewayToolOperation({
      connectionId: args.connectionId, scopeKey: this.scopeKey(context), operation: "gateway/tools/list", preparingCall: true, signal,
      onSignInRequired: this.signInElicitation(args.connectionId, context, signal),
    }) as McpGatewayTool[];
    const tool = tools.find((entry) => entry.toolName === args.toolName);
    // Only an authorized script may present a manifest pin. Approval and the
    // owner's final catalog check always use the current session revision.
    if (context.recheckScriptAccess && tool?.scriptSchemaRevision && tool.scriptSchemaRevision === revision) {
      revision = tool.schemaRevision;
    }
    // A script cannot adopt a different identity or revision across sign-in.
    if (context.recheckScriptAccess && (tool?.connectionId !== args.connectionId
      || tool.schemaRevision !== revision || tools.filter(t => t.toolName === args.toolName).length !== 1)) {
      throw new ScriptToolError("CAPABILITY_DENIED");
    }
    if (!tool || !revision || (tool.schemaRevision !== revision && tool.priorSchemaRevision !== revision)) {
      throw new Error("The tool schema or authorization changed. Search again.");
    }
    if (this.options.toolAllowed?.(tool, context) === false) {
      if (context.recheckScriptAccess) throw new ScriptToolError("CAPABILITY_DENIED");
      throw new Error("This MCP tool is not permitted for the calling thread.");
    }
    try {
      await validateGatewayArguments(tool.definition, args.arguments);
    } catch (error) {
      if (context.recheckScriptAccess) throw new ScriptToolError("VALIDATION_ERROR");
      throw error;
    }
    await this.requireSelected(args.connectionId, context, signal);
    const source: McpGatewaySource = {
      connectionId: tool.connectionId, serverName: tool.serverName,
      toolName: tool.toolName, schemaRevision: tool.schemaRevision,
    };
    const invocation = { ...source, arguments: args.arguments };
    const approval = tool.consentRevision
      ? await this.options.approve(invocation, context, signal, tool.definition.annotations, gatewayCatalogRevision(tools), tool.consentRevision)
      : await this.options.approve(invocation, context, signal, tool.definition.annotations, gatewayCatalogRevision(tools));
    if (!approval) {
      if (context.recheckScriptAccess) throw new ScriptToolError("CAPABILITY_DENIED");
      throw new Error("The MCP tool invocation was not approved.");
    }
    await this.requireSelected(args.connectionId, context, signal);
    await context.recheckScriptAccess?.();
    if (this.options.toolAllowed?.(tool, context) === false) {
      if (context.recheckScriptAccess) throw new ScriptToolError("CAPABILITY_DENIED");
      throw new Error("This MCP tool is no longer permitted for the calling thread.");
    }
    // The owner lists and validates again, preventing schema/auth changes while
    // approval was pending from executing a different operation under that grant.
    const elicit = this.options.elicit;
    const result = await this.options.connections.requestGatewayToolOperation({
      connectionId: args.connectionId, scopeKey: this.scopeKey(context),
      operation: "gateway/tools/call", invocation, signal,
      onProgress: (progress) => {
        extend();
        context.reportMcpProgress?.(progress);
      },
      // The thread's card shows forms and links alike.
      ...(elicit ? { elicitUrl: true, elicit: async (request: ElicitRequestParams, formSignal: AbortSignal) =>
        await elicit(request, invocation, context, AbortSignal.any([signal, formSignal])) } : {}),
    }) as CallToolResult;
    if (typeof approval === "object") await approval.onInvoked();
    return { source, result };
  }

  /** Discovery may show the owner's sign-in prompt. Upstream forms remain
   * restricted to an approved tool call by the owner's elicitation router. */
  private signInElicitation(connectionId: string, context: AgentToolCallContext, signal: AbortSignal) {
    const elicit = this.options.elicit;
    if (!elicit) return undefined;
    return async (request: ElicitRequestParams, formSignal: AbortSignal) =>
      await elicit(request, { serverName: connectionId }, context, AbortSignal.any([signal, formSignal]));
  }

  private scopeKey(context: AgentToolCallContext): string {
    return this.options.scopeKey?.(context) ?? JSON.stringify(["gateway", context.backend, context.threadId]);
  }

  private async readSelection(id: string | undefined, context: AgentToolCallContext, signal: AbortSignal) {
    // Pin the binding before the async host check. A rejected request never
    // reaches the broker, and a general search does not target omitted tools.
    const denied = id && this.options.connections.observeGatewaySelection?.(id, this.scopeKey(context));
    const selected = await this.options.selectedConnections(context);
    if (id && denied && !signal.aborted && !selected.includes(id)) await denied();
    return selected;
  }

  private async requireSelected(id: string, context: AgentToolCallContext, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!(await this.readSelection(id, context, signal)).includes(id)) {
      if (context.recheckScriptAccess) throw new ScriptToolError("CAPABILITY_DENIED");
      throw new Error("This connection is no longer selected for the calling thread.");
    }
    signal.throwIfAborted();
  }

  /**
   * Runs one operation under `timeout`. With `maxTotalTimeout`, `extend`
   * restarts that timeout, as the upstream server's progress reports do,
   * but never past the total.
   */
  private async run<T>(
    context: AgentToolCallContext,
    timeout: number,
    operation: (signal: AbortSignal, deadlineAt: number, extend: () => void) => Promise<T>,
    maxTotalTimeout?: number,
  ): Promise<T> {
    const deadlineAt = Date.now() + timeout;
    const entry = { context, controller: new AbortController() };
    const idleMs = timeout + (timeout === MCP_GATEWAY_TOOL_SEARCH_TIMEOUT_MS ? MCP_DISCOVERY_RESPONSE_GRACE_MS : 0);
    const deadline = maxTotalTimeout === undefined ? undefined : progressExtendedTimeout(idleMs, maxTotalTimeout);
    const signal = AbortSignal.any([
      entry.controller.signal,
      deadline?.signal ?? AbortSignal.timeout(idleMs),
      ...(context.signal ? [context.signal] : []),
    ]);
    this.running.add(entry);
    try {
      signal.throwIfAborted();
      return await operation(signal, deadlineAt, deadline?.extend ?? (() => undefined));
    } finally {
      deadline?.clear();
      this.running.delete(entry);
    }
  }
}
