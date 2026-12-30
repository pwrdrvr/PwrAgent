import type { Result } from "@modelcontextprotocol/sdk/types.js";
import { MCP_SKILLS_EXTENSION } from "./mcp-skills-relay";

export const MCP_MODERN_VERSION = "2026-07-28";
const prefix = "io.modelcontextprotocol/";
export const MCP_EVENTS_EXTENSION = prefix + "events";

export function modernMcpMetadata(clientInfo: unknown): Record<string, unknown> {
  return {
    [prefix + "protocolVersion"]: MCP_MODERN_VERSION,
    [prefix + "clientInfo"]: clientInfo,
    [prefix + "clientCapabilities"]: { extensions: { [MCP_EVENTS_EXTENSION]: {}, [MCP_SKILLS_EXTENSION]: {} } },
  };
}

export function modernMcpError(code: number): boolean {
  return code === -32020 || code === -32021 || code === -32022;
}

/** The wire allows an omitted identity. Only the SDK needs a placeholder. */
export function modernServer(result: Result) {
  const info = result._meta?.[prefix + "serverInfo"];
  const capabilities = result.capabilities;
  if (!Array.isArray(result.supportedVersions) || !result.supportedVersions.includes(MCP_MODERN_VERSION)
    || (result.resultType !== undefined && result.resultType !== "complete")
    || !capabilities || typeof capabilities !== "object" || Array.isArray(capabilities)
    || (info !== undefined && (!info || typeof info !== "object" || Array.isArray(info)))) {
    return undefined;
  }
  return {
    capabilities: capabilities as Record<string, unknown>,
    info: info as Record<string, unknown> | undefined,
  };
}
