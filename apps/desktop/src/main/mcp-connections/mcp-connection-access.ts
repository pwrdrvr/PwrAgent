import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import type {
  McpConnectionAccess,
  McpConnectionAccessWorkspace,
  McpConnectionRecord,
} from "@pwragent/shared/contracts/mcp-connections";
import { gatewayToolRequiresApproval } from "./mcp-gateway-catalog";

/**
 * The one access report Settings knows how to read.
 *
 * A server that wants Settings to show what the signed-in account can reach
 * publishes a tool by this name that takes no arguments, marks itself
 * read-only and not destructive, and returns
 * `structuredContent: { workspaces: [{ workspace, name, role?, platform?,
 * production?, permissions: string[] }] }`. PwrApps' hosted MCP server does.
 *
 * Every other server gets no `access` at all. Nothing here is guessed from
 * OAuth scopes, a tool's input enum, or how many tools a server lists: those
 * say what a server could offer, not what it granted this account.
 */
export const MCP_ACCESS_REPORT_TOOL = "list_workspaces";

/**
 * The server's access report, when it publishes one PwrAgent may call
 * without arguments. Its name alone is not enough: it must also say it is
 * read-only and not destructive, and take nothing.
 */
export function findMcpAccessReportTool(tools: readonly Tool[]): Tool | undefined {
  const tool = tools.find((candidate) => candidate.name === MCP_ACCESS_REPORT_TOOL);
  if (!tool) return undefined;
  if (tool.annotations?.readOnlyHint !== true) return undefined;
  if (tool.annotations.destructiveHint === true) return undefined;
  const schema = tool.inputSchema as { properties?: unknown; required?: unknown } | undefined;
  if (Array.isArray(schema?.required) && schema.required.length > 0) return undefined;
  if (
    schema?.properties
    && typeof schema.properties === "object"
    && Object.keys(schema.properties).length > 0
  ) {
    return undefined;
  }
  return tool;
}

/**
 * Whether Settings may call the report without the operator asking.
 *
 * Only when the connection is on and none of its Tool approval settings --
 * the connection's own or any project's -- would ask before calling this
 * tool. An explicit "Check access" from the operator is their own approval
 * and does not come through here.
 */
export function mayReadMcpAccessUnasked(
  connection: Pick<McpConnectionRecord, "enabled" | "toolApproval" | "projectToolApprovals">,
  tool: Tool,
): boolean {
  if (!connection.enabled) return false;
  const modes = [
    connection.toolApproval ?? "auto",
    ...(connection.projectToolApprovals ?? []).map((entry) => entry.toolApproval),
  ];
  return modes.every((mode) => !gatewayToolRequiresApproval(tool.annotations, mode));
}

const MALFORMED_REPORT = "The server's access report was not in the expected form.";

function text(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function workspace(value: unknown): McpConnectionAccessWorkspace | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entry = value as Record<string, unknown>;
  const id = text(entry.workspace);
  if (!id) return undefined;
  const name = text(entry.name) ?? id;
  // A serializer may write null for an optional field it has no value for.
  const present = (field: unknown) => field !== undefined && field !== null;
  if (present(entry.role) && typeof entry.role !== "string") return undefined;
  if (present(entry.platform) && typeof entry.platform !== "boolean") return undefined;
  if (present(entry.production) && typeof entry.production !== "boolean") return undefined;
  if (!Array.isArray(entry.permissions)) return undefined;
  const permissions: string[] = [];
  for (const permission of entry.permissions) {
    const cleaned = text(permission);
    if (!cleaned) return undefined;
    if (!permissions.includes(cleaned)) permissions.push(cleaned);
  }
  const role = text(entry.role);
  return {
    id,
    name,
    ...(role ? { role } : {}),
    ...(entry.platform === true ? { platform: true as const } : {}),
    ...(entry.production === true ? { production: true as const } : {}),
    permissions,
  };
}

/**
 * Read a report's result, all or nothing. A result that is an error, or has
 * any entry out of shape, is a failure rather than a partial list: showing
 * some workspaces as if they were all of them would understate access as
 * surely as an old list would overstate it.
 */
export function parseMcpAccessReport(source: string, result: unknown): McpConnectionAccess {
  const failed = (message: string): McpConnectionAccess => ({ state: "failed", source, message });
  if (!result || typeof result !== "object") return failed(MALFORMED_REPORT);
  const { isError, structuredContent } = result as { isError?: unknown; structuredContent?: unknown };
  if (isError === true) return failed("The server could not report this account's access.");
  if (!structuredContent || typeof structuredContent !== "object" || Array.isArray(structuredContent)) {
    return failed(MALFORMED_REPORT);
  }
  const entries = (structuredContent as { workspaces?: unknown }).workspaces;
  if (!Array.isArray(entries)) return failed(MALFORMED_REPORT);
  const workspaces: McpConnectionAccessWorkspace[] = [];
  const ids = new Set<string>();
  for (const value of entries) {
    const entry = workspace(value);
    if (!entry || ids.has(entry.id)) return failed(MALFORMED_REPORT);
    ids.add(entry.id);
    workspaces.push(entry);
  }
  return { state: "reported", source, workspaces };
}
