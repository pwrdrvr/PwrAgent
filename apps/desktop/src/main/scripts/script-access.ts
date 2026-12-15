import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import { automationMcpToolAllowed, type AutomationMcpServer, buildAutomationMcpPolicy } from "../automations/automation-mcp-policy";
import type { AutomationExecutionProfile } from "@pwragent/shared/contracts/automations";
import type { ScriptData } from "@pwragent/shared/scripts";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";

export function scriptRequestAllowed(
  mode: unknown, name: string, args: ScriptData, profile?: AutomationExecutionProfile,
  servers?: AutomationMcpServer[],
): boolean {
  if (!isThreadExecutionMode(mode) || checkAgentAccessRequest(mode, args)
    || (profile?.executionMode && checkAgentAccessRequest(profile.executionMode, args))) return false;
  if (name === "call_mcp_tool" || name === "read_mcp_context" || name === "search_mcp_tools") {
    const { connectionId, toolName } = args;
    const server = servers?.find((entry) => entry.connectionId === connectionId);
    if (servers && !server) return false;
    const names = server ? [server.name, ...(server.aliases ?? [])] : [String(connectionId)];
    if (profile?.mcpAllowlist?.length) {
      if (typeof connectionId !== "string") return false;
      try {
        const policy = buildAutomationMcpPolicy({
          servers: servers ?? [{ name: connectionId, connectionId }],
          mcpAllowlist: profile.mcpAllowlist,
        });
        if (!policy.connectionIds.includes(connectionId)) return false;
      } catch {
        return false;
      }
    }
    if (name === "call_mcp_tool" && (typeof connectionId !== "string" || typeof toolName !== "string"
      || !automationMcpToolAllowed(profile?.toolAllowlist, names, toolName))) return false;
  }
  return true;
}
