import { createHash } from "node:crypto";
import type {
  ListMcpServerStatusParams, ListMcpServerStatusResponse, McpResourceReadParams, McpResourceReadResponse,
  McpServerToolCallParams, McpServerToolCallResponse, ThreadItem,
} from "@pwrdrvr/codex-app-server-protocol/v2";
import { codexMcpAppResourceUri, mcpAppNetworkPolicy } from "@pwragent/shared/codex-mcp-app";
import type { CallMcpAppToolRequest, ReadMcpAppResponse } from "@pwragent/shared/contracts/agent";

type AppItem = Extract<ThreadItem, { type: "mcpToolCall" }>;
type Registration = ListMcpServerStatusResponse["data"][number];
type Rpc = (method: string, params: object) => Promise<unknown>;
const MAX_DOCUMENT_BYTES = 5 * 1024 * 1024;

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export function resolveMcpAppItem(item: ThreadItem | undefined): { item: AppItem; uri: string } {
  if (item?.type !== "mcpToolCall") throw new Error("This item has no MCP app.");
  const uri = codexMcpAppResourceUri(item);
  if (!uri || !item.server || !item.tool) throw new Error("This tool result has no available app.");
  return { item, uri };
}

/** Ask for the invocation's registration. Older inventories may return every registration. */
export async function readMcpAppRegistration(rpc: Rpc, threadId: string, item: AppItem): Promise<Registration> {
  let registration: Registration | undefined;
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const params: ListMcpServerStatusParams = {
      threadId, serverName: item.server, environmentId: item.environmentId ?? null, detail: "toolsAndAuthOnly", limit: 100,
      ...(item.server === "codex_apps" && item.appContext?.connectorId ? { connectorId: item.appContext.connectorId } : {}),
      ...(cursor ? { cursor } : {}),
    };
    const page = await rpc("mcpServerStatus/list", params) as ListMcpServerStatusResponse;
    for (const server of page.data) {
      if (server.name !== item.server || (item.environmentId && server.environmentId !== item.environmentId)) continue;
      if (registration) throw new Error("The original MCP server is ambiguous and unavailable in this thread.");
      registration = server;
    }
    cursor = page.nextCursor ?? undefined;
    if (cursor && seen.has(cursor)) throw new Error("Codex returned an incomplete MCP inventory.");
    if (cursor) seen.add(cursor);
  } while (cursor);

  if (!registration || (registration.environmentId ?? null) !== (item.environmentId ?? null)
    || (registration.pluginId ?? null) !== (item.pluginId ?? null)
    || registration.authStatus === "notLoggedIn" || (registration.runtimeStatus && registration.runtimeStatus !== "connected") || registration.toolsError
    || !Object.hasOwn(registration.tools, item.tool)) {
    throw new Error("The original MCP server or tool grant is unavailable in this thread.");
  }
  return registration;
}

async function readMcpAppResource(rpc: Rpc, threadId: string, item: AppItem, uri: string) {
  const hosted = item.server === "codex_apps";
  const params: McpResourceReadParams = { threadId, server: item.server, environmentId: item.environmentId ?? null,
    uri, ...(hosted ? { originCallId: item.id } : {}),
  };
  const response = await rpc("mcpServer/resource/read", params) as McpResourceReadResponse;
  if (hosted && response.originCallId !== item.id) throw new Error("Codex could not verify the app account for this call.");
  const content = response.contents.find(entry => entry.uri === uri
    && entry.mimeType?.replace(/\s+/g, "").toLowerCase() === "text/html;profile=mcp-app");
  if (!content) throw new Error("The server did not return an MCP app document.");
  return content;
}

type AppTurn = Pick<CallMcpAppToolRequest, "threadId" | "turnId">;

function appBinding(turn: AppTurn, item: AppItem, uri: string, registration: Registration): string {
  return createHash("sha256").update(JSON.stringify([
    turn.threadId, turn.turnId, item.id, item.server, item.environmentId ?? null, item.tool, uri,
    registration.pluginId ?? null, registration.httpOrigin ?? null, item.appContext?.connectorId, item.appContext?.linkId,
  ])).digest("hex");
}

export async function readMcpAppDocument(rpc: Rpc, turn: AppTurn, item: AppItem, uri: string, registration: Registration): Promise<ReadMcpAppResponse> {
  const content = await readMcpAppResource(rpc, turn.threadId, item, uri);
  const ui = record(record(content._meta)?.ui);
  if (Object.keys(record(ui?.permissions) ?? {}).length) {
    throw new Error("This app requests device permissions that are unavailable in this viewer.");
  }
  const network = mcpAppNetworkPolicy(ui?.csp);
  const html = "text" in content ? content.text
    : content.blob.length <= Math.ceil(MAX_DOCUMENT_BYTES / 3) * 4
      ? Buffer.from(content.blob, "base64").toString("utf8") : "";
  if (!html || html.length > MAX_DOCUMENT_BYTES || Buffer.byteLength(html) > MAX_DOCUMENT_BYTES || !html.trim()) {
    throw new Error("The app document is empty or too large to display.");
  }
  // Codex represents absent optional fields as null. MCP Apps expects them omitted.
  const result = item.result;
  return {
    binding: appBinding(turn, item, uri, registration), server: item.server, tool: item.tool, resourceUri: uri,
    ...(network ? { network } : {}), html, arguments: record(item.arguments) ?? {},
    result: {
      content: result?.content ?? [],
      ...(record(result?.structuredContent) ? { structuredContent: result?.structuredContent } : {}),
      ...(record(result?._meta) ? { _meta: result?._meta } : {}),
    },
  };
}

function toolAllowsApp(meta: Record<string, unknown> | undefined): boolean {
  const ui = record(meta?.ui);
  const visibility = ui?.visibility;
  if (visibility !== undefined) return Array.isArray(visibility) && visibility.includes("app");
  const widgetAccessible = meta?.["openai/widgetAccessible"];
  if (widgetAccessible !== undefined) return widgetAccessible === true;
  // MCP Apps defaults to model and app visibility. Legacy widgets must opt in.
  return Boolean(ui || meta?.["ui/resourceUri"]) || !meta?.["openai/outputTemplate"];
}

export async function callMcpAppTool(rpc: Rpc, request: CallMcpAppToolRequest, item: AppItem, server: Registration) {
  const { uri } = resolveMcpAppItem(item);
  if (appBinding(request, item, uri, server) !== request.binding) throw new Error("The app changed. Close and reopen it.");
  const tool = Object.hasOwn(server.tools, request.tool) ? server.tools[request.tool] : undefined;
  const meta = record(tool?._meta);
  if (!tool || tool.name !== request.tool || !toolAllowsApp(meta)) throw new Error("This tool is unavailable to the app.");
  const connector = item.appContext?.connectorId;
  const toolConnector = meta?.connector_id ?? meta?.connectorId;
  if ((item.server === "codex_apps" || connector || toolConnector) && (!connector || connector !== toolConnector)) {
    throw new Error("This tool belongs to a different app or its account grant is unavailable.");
  }
  const link = item.appContext?.linkId;
  if (connector && ((link !== null && (typeof link !== "string" || !link.trim() || link.startsWith("synthetic_link::")))
    || (meta && Object.hasOwn(meta, "link_id") && meta.link_id !== link))) {
    throw new Error("The original app account grant is unavailable.");
  }
  if (!record(request.arguments)) throw new Error("App tool arguments must be an object.");
  if (item.server === "codex_apps") {
    // A hosted account's origin-call grant can expire while its frame is still open.
    await readMcpAppResource(rpc, request.threadId, item, uri);
  }
  // Validate the transport boundary before converting input to the protocol JSON type.
  const encoded = JSON.stringify(request.arguments);
  if (!encoded || Buffer.byteLength(encoded) > 128 * 1024) throw new Error("App tool arguments are too large.");
  const params: McpServerToolCallParams = { threadId: request.threadId, server: item.server,
    environmentId: item.environmentId ?? null, tool: request.tool, arguments: JSON.parse(encoded),
    ...(connector ? { _meta: { connector_id: connector, link_id: item.appContext!.linkId } } : {}),
  };
  return await rpc("mcpServer/tool/call", params) as McpServerToolCallResponse;
}
