import type { AppServerThreadActivityDetail, AppServerThreadOutputFile } from "@pwragent/shared/contracts/normalized-app-server";
import { CLAUDE_MCP_GATEWAY_TOOL } from "./claude-permissions";

type ClaudeOutputSource = AppServerThreadActivityDetail["outputSource"];

/** Newer CLI frames include the original MCP tool name alongside its qualified name. */
export function claudeMcpToolNames(message: object): Map<string, string> | undefined {
  if (!("tool_use_meta" in message) || !Array.isArray(message.tool_use_meta)) return undefined;
  const names = new Map<string, string>();
  for (const meta of message.tool_use_meta) {
    if (typeof meta?.id === "string" && typeof meta.tool_name === "string" && meta.tool_name) {
      names.set(meta.id, meta.tool_name);
    }
  }
  return names;
}

/** Keep only the identity needed when a result arrives, possibly in a later turn. */
export function claudeOutputSource(tool: string, input: Record<string, unknown>, mcpTool?: string): ClaudeOutputSource {
  if (tool === "Projects" && input.method === "project_write") return "project_write";
  if (!tool.startsWith("mcp__")) return undefined;
  const server = mcpTool && tool.endsWith(`__${mcpTool}`)
    ? tool.slice(5, -mcpTool.length - 2)
    : /^mcp__(.+?)__.+$/u.exec(tool)?.[1];
  if (!server) return undefined;
  const connectionId = tool === CLAUDE_MCP_GATEWAY_TOOL && nonempty(input.connectionId);
  return { server, ...(connectionId ? { connectionId } : {}) };
}

function nonempty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function claudeResourceFiles(source: ClaudeOutputSource, links: unknown): AppServerThreadOutputFile[] {
  if (!source || source === "project_write" || !Array.isArray(links)) return [];
  const files: AppServerThreadOutputFile[] = [];
  const seen = new Set<string>();
  for (const link of links) {
    const name = nonempty(link?.name);
    const uri = nonempty(link?.uri);
    if (!name || !uri || !URL.canParse(uri) || seen.has(uri)) continue;
    seen.add(uri);
    const title = nonempty(link.title);
    const mimeType = nonempty(link.mimeType);
    files.push({ kind: "resource", ...source, uri, name, ...(title ? { title } : {}), ...(mimeType ? { mimeType } : {}) });
  }
  return files;
}

export function claudeResultFiles(source: ClaudeOutputSource, result: unknown): AppServerThreadOutputFile[] {
  if (!source || !result || typeof result !== "object") return [];
  const record = result as Record<string, unknown>;
  if (source !== "project_write") return claudeResourceFiles(source, record.resourceLinks);
  const name = nonempty(record.path);
  const documentId = nonempty(record.doc_uuid);
  return record.method === "project_write" && record.present_to_user === true && name && documentId
    ? [{ kind: "projectDocument", documentId, name }] : [];
}
