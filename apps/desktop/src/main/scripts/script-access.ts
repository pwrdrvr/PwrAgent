import { EMBEDDINGS_EMBED_TOOL } from "@pwragent/shared/embeddings";
import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import { assignedAgentRequiresFullAccess } from "../agent-tools/pwragent-assigned-agent-tools";
import { workflowRequiresFullAccess } from "../agent-tools/pwragent-workflow-graph-agent-tools";
import { automationMcpToolAllowed, type AutomationMcpServer, selectAutomationMcpServers } from "../automations/automation-mcp-policy";
import type { AutomationExecutionProfile } from "@pwragent/shared/contracts/automations";
import type { ScriptCapabilities, ScriptData } from "@pwragent/shared/scripts";
import { SCRIPT_CONNECTOR_GRANT_PATTERN, SCRIPT_SCHEMA_REVISION_PATTERN, scriptConnectorGrant, scriptToolName } from "@pwragent/shared/script-tools";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";

export type ScriptPolicy = {
  capabilities: ScriptCapabilities;
  profile?: AutomationExecutionProfile;
  scriptProject?: string;
  scriptRouting?: import("../agent-tools/agent-tool-definition").AgentToolCallContext["scriptRouting"];
  readThrough?: (load: () => Promise<unknown>) => Promise<unknown>;
};

export function scriptOperationSupported(name: string): boolean {
  if (name !== "decisions_invoke" && !scriptToolName(name)) return false;
  // Discovery and context reads can fan out across a connection. Agents
  // discover with search_mcp_tools, then declare the specific target.
  return !["search_mcp_tools", "read_mcp_context", "manage_mcp_connections"].includes(name);
}

export function scriptOperationAllowed(name: string, mode: unknown): boolean {
  return isThreadExecutionMode(mode) && scriptOperationSupported(name)
    && (mode === "full-access" || (!assignedAgentRequiresFullAccess(name) && !workflowRequiresFullAccess(name)
      && !/^(prompt_template|routing_rule)_(upsert|delete|restore)$/.test(name)));
}

/** Check saved selections without opening a connector. The exact tool and
 * revision still need a live gateway check on every call. */
export function scriptGatewayAvailable(connectionIds: readonly string[], role?: ReadonlySet<string>): boolean {
  if (!role) return connectionIds.length > 0;
  if (!role.has("call_mcp_tool")) return false;
  const selected = new Set(connectionIds);
  for (const grant of role) {
    const match = SCRIPT_CONNECTOR_GRANT_PATTERN.exec(grant);
    if (match && selected.has(match[1])) return true;
  }
  return false;
}

export function scriptDeclared(capabilities: ScriptCapabilities, name: string, args: ScriptData, pinnedScript = false) {
  if (name === "decisions_invoke") return capabilities.decisions === true;
  if (!scriptOperationSupported(name) || !capabilities.tools?.includes(name)) return false;
  if (name !== "call_mcp_tool") return true;
  const grant = scriptConnectorGrant(args.connectionId, args.toolName);
  if (!grant || !capabilities.tools.includes(grant)) return false;
  // Older direct scripts can present a live session revision. Never let one
  // opt into a durable pin just by supplying it as an argument.
  const pinned = typeof args.schemaRevision === "string" && SCRIPT_SCHEMA_REVISION_PATTERN.test(args.schemaRevision);
  if (capabilities.connectorGrants === undefined) return !pinnedScript && !pinned;
  return pinned && capabilities.connectorGrants.some(entry => entry.connectionId === args.connectionId
    && entry.toolName === args.toolName && entry.schemaRevision === args.schemaRevision);
}

export function scriptRequestAllowed(
  mode: unknown, name: string, args: ScriptData, profile?: AutomationExecutionProfile,
  servers?: AutomationMcpServer[], capabilities?: ScriptCapabilities, role?: readonly string[],
): boolean {
  if (!isThreadExecutionMode(mode) || !scriptOperationAllowed(name, mode)
    || checkAgentAccessRequest(mode, args)
    || (profile?.executionMode && (!scriptOperationAllowed(name, profile.executionMode)
      || checkAgentAccessRequest(profile.executionMode, args)))) return false;
  if (capabilities && !scriptDeclared(capabilities, name, args)) return false;
  if ((name === "handoff_task" || name === "workflow_task_start") && args.selection) {
    const worker = (args.selection as { worker?: { kind?: string } }).worker;
    if (worker && worker.kind !== "unassigned"
      && !scriptRequestAllowed(mode, "assigned_agent_dispatch", args, profile, servers, capabilities, role)) return false;
  }
  if (role && !role.includes(name)) return false;
  if (name === "agent_memory" && args.scope !== undefined
    && args.action !== "list" && args.action !== "read_index" && args.action !== "read_note" && args.action !== "recall"
    && !(args.action === "consolidate" && args.dryRun === true)
    && (mode !== "full-access" || (profile?.executionMode && profile.executionMode !== "full-access"))) return false;
  if (name === EMBEDDINGS_EMBED_TOOL) return automationMcpToolAllowed(profile?.toolAllowlist, ["pwragent"], name);
  if (name !== "call_mcp_tool") return !profile?.toolAllowlist?.length || profile.toolAllowlist.includes(name);

  const { connectionId, toolName } = args;
  const grant = scriptConnectorGrant(connectionId, toolName);
  if (!grant || !capabilities || (role && !role.includes(grant))
    || !servers || typeof toolName !== "string") return false;
  const targets = servers.filter(entry => entry.connectionId === connectionId);
  const server = targets[0];
  if (!server || targets.length !== 1) return false;
  const names = [server.name, ...(server.aliases ?? [])];
  try {
    const selected = selectAutomationMcpServers(servers, profile?.mcpAllowlist);
    if (selected && !selected.has(server)) return false;
    const tools = profile?.toolAllowlist;
    if (!automationMcpToolAllowed(tools, names, toolName)) return false;
    // A qualified grant using a display alias must resolve uniquely too.
    if (tools?.length && !tools.includes(toolName)) {
      const aliases = names.filter(alias => tools.includes("mcp__" + alias + "__" + toolName));
      if (!selectAutomationMcpServers(servers, aliases)?.has(server)) return false;
    }
  } catch {
    return false;
  }
  return true;
}
