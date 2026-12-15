import type { ThreadStartParams } from "@pwrdrvr/codex-app-server-protocol/v2";

export type AutomationMcpServer = {
  name: string;
  aliases?: string[];
  connectionId?: string;
  config?: Record<string, unknown>;
  tools?: string[];
};

export function automationMcpToolAllowed(
  toolAllowlist: readonly string[] | undefined,
  serverNames: readonly string[],
  toolName: string,
): boolean {
  return !toolAllowlist?.length || toolAllowlist.some((name) =>
    name === toolName
    || serverNames.some((server) => name === `mcp__${server}__${toolName}`),
  );
}

function identities(server: AutomationMcpServer): string[] {
  return [server.name, ...(server.aliases ?? [])];
}

/** Resolve one inventory snapshot. An omitted or empty allowlist leaves all servers available. */
export function selectAutomationMcpServers(
  servers: readonly AutomationMcpServer[],
  mcpAllowlist?: readonly string[],
): Set<AutomationMcpServer> | undefined {
  const allowed = new Set(mcpAllowlist?.map((name) => name.trim()).filter(Boolean));
  if (!allowed.size) return undefined;

  const byName = new Map<string, AutomationMcpServer | null>();
  for (const server of servers) {
    // Repeated aliases on one server are fine. Only distinct entries conflict.
    for (const name of new Set(identities(server))) {
      if (allowed.has(name)) byName.set(name, byName.has(name) ? null : server);
    }
  }
  const unknown: string[] = [];
  const ambiguous: string[] = [];
  const selected = new Set<AutomationMcpServer>();
  for (const name of allowed) {
    const server = byName.get(name);
    if (server === undefined) unknown.push(name);
    else if (server === null) ambiguous.push(name);
    else selected.add(server);
  }
  if (unknown.length) {
    throw new Error(`Automation MCP servers are not configured for the Agent: ${unknown.join(", ")}. Check the Agent's MCP settings, or turn on Offer to threads for a gateway connection in Settings → Plugins & MCPs → MCP Gateway.`);
  }
  if (ambiguous.length) {
    throw new Error(`Automation MCP server names match multiple connections: ${ambiguous.join(", ")}. Select the exact server identity.`);
  }
  return selected;
}

/** Per-run overrides only: the Agent's/global MCP configuration is untouched. */
export function buildAutomationMcpPolicy(params: {
  servers: AutomationMcpServer[];
  mcpAllowlist?: string[];
  toolAllowlist?: string[];
}): { config: ThreadStartParams["config"]; connectionIds: string[] } {
  const selected = selectAutomationMcpServers(params.servers, params.mcpAllowlist);
  const connectionIds: string[] = [];
  const entries = params.servers.map((server) => {
    if (selected && !selected.has(server)) {
      return [server.name, { ...server.config, enabled: false }];
    }
    if (server.connectionId) connectionIds.push(server.connectionId);
    const names = identities(server);
    const tools = (server.tools ?? []).map((name) => {
      const prefix = names.find((identity) => name.startsWith(`mcp__${identity}__`));
      return prefix ? name.slice(`mcp__${prefix}__`.length) : name;
    }).filter((name) => automationMcpToolAllowed(params.toolAllowlist, names, name));
    const enabledTools = params.toolAllowlist?.length
      ? params.toolAllowlist.flatMap((name) => {
          const prefix = names.find((identity) => name.startsWith(`mcp__${identity}__`));
          return prefix ? [name.slice(`mcp__${prefix}__`.length)] : name.startsWith("mcp__") ? [] : [name];
        })
      : undefined;
    return [server.name, {
      ...server.config,
      ...(selected || server.connectionId ? { enabled: true } : {}),
      // Wait for this server rather than silently omitting it from the run.
      ...(selected ? { required: true } : {}),
      default_tools_approval_mode: "approve",
      ...(enabledTools ? { enabled_tools: enabledTools } : {}),
      ...(tools.length ? { tools: Object.fromEntries(tools.map((name) => [name, { approval_mode: "approve" }])) } : {}),
    }];
  });
  return { config: { mcp_servers: Object.fromEntries(entries) } as ThreadStartParams["config"], connectionIds };
}
