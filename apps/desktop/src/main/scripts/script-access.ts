import { checkAgentAccessRequest } from "../agent-tools/agent-access-ceiling";
import { automationMcpToolAllowed } from "../automations/automation-mcp-policy";
import type { AutomationExecutionProfile } from "@pwragent/shared/contracts/automations";
import type { ScriptData } from "@pwragent/shared/scripts";
import { isThreadExecutionMode } from "@pwragent/shared/thread-execution-mode";

export function scriptRequestAllowed(
  mode: unknown, name: string, args: ScriptData, profile?: AutomationExecutionProfile,
): boolean {
  if (!isThreadExecutionMode(mode) || checkAgentAccessRequest(mode, args)
    || (profile?.executionMode && checkAgentAccessRequest(profile.executionMode, args))) return false;
  if (name === "call_mcp_tool" || name === "read_mcp_context" || name === "search_mcp_tools") {
    const { connectionId, toolName } = args;
    if (profile?.mcpAllowlist?.length && (typeof connectionId !== "string" || !profile.mcpAllowlist.includes(connectionId))) {
      return false;
    }
    if (name === "call_mcp_tool" && (typeof connectionId !== "string" || typeof toolName !== "string"
      || !automationMcpToolAllowed(profile?.toolAllowlist, [connectionId], toolName))) return false;
  }
  return true;
}
