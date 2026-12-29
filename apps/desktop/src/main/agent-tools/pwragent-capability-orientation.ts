import { FORGE_AGENT_WRITE_TOOL_GROUPS, isForgeWriteToolName, type ForgeAgentToolPolicy } from "@pwragent/shared/contracts/forge-agent-tools";

export const FILE_OUTLINE = "file_outline";
export const HANDOFF_TASK = "handoff_task";
export const CREATE_JOB_MONITOR = "create_monitor_delegation";
export const SETUP_DISCOVER = "setup_discover";
export const READ_TOOL_GUIDE = "read_tool_guide";

export const ORIENTED_PWRAGENT_TOOLS: ReadonlySet<string> = new Set([
  FILE_OUTLINE,
  HANDOFF_TASK,
  CREATE_JOB_MONITOR,
  READ_TOOL_GUIDE,
  SETUP_DISCOVER,
  "setup_request",
  "setup_status",
]);

export const forgeEntryPoints = ["get_pull_request", "create_pull_request", "get_forge_status"];

export function allowsForgeHint(name: string, policy: ForgeAgentToolPolicy): boolean {
  if (!forgeEntryPoints.includes(name)) return true;
  const group = isForgeWriteToolName(name) ? FORGE_AGENT_WRITE_TOOL_GROUPS[name] : "read";
  return policy.enabled && policy.access[group] !== "off";
}

// ORIENTED_PWRAGENT_TOOLS also grants access on the scoped stdio bridge.
// Track additional names for prompt guidance without changing that allowlist.
export const CAPABILITY_PROMPT_TOOLS: ReadonlySet<string> = new Set([
  ...ORIENTED_PWRAGENT_TOOLS,
  ...forgeEntryPoints,
]);

export function forgeInstruction(has: (name: string) => boolean): string | undefined {
  const names = forgeEntryPoints.filter(has);
  return names.length
    ? `For PRs/MRs, issues, CI and stacks, prefer PwrAgent tools over gh/glab or git when supported. Try ${names.join(", ")}. Never bypass denials.`
    : undefined;
}

const monitorInstruction = "When available, use create_monitor_delegation for an explicit Job Monitor or a long command without a built-in wait.";

// The system guidance already conditions monitor creation on availability.
// Removing that capability alone doesn't invalidate the rest of the append.
export function systemOrientationCovers(system: string, current: string | undefined): boolean {
  return system === current || system.replace(monitorInstruction + " ", "") === current;
}

const searchInstructions = {
  codex: "Search exact names with tool_search. In Code Mode use tools.tool_search in exec and invoke the returned tool.",
  codexDirect: "Call the listed PwrAgent tools directly.",
  claude: "Use ToolSearch to load the matching mcp__pwragent__ tool if deferred, then call it.",
  acp: "Call listed tools directly. For others, search PwrAgent tool_search for the exact schema, then use call_pwragent_tool with arguments matching it.",
  acpDirect: "Call the listed PwrAgent MCP tools directly.",
};

/**
 * @param skills The harness-aware skill index: one line where the harness
 * lists PwrAgent's skills natively, the compact listing where it cannot.
 * Sent only with the workflow tools the skills drive.
 */
export function buildPwrAgentCapabilityOrientation(
  has: (name: string) => boolean,
  route: keyof typeof searchInstructions,
  skills?: string,
): string | undefined {
  const handoff = has(HANDOFF_TASK);
  const monitor = has(CREATE_JOB_MONITOR);
  const outline = has(FILE_OUTLINE);
  const forge = forgeInstruction(has);
  const setup = has(SETUP_DISCOVER);
  if (!handoff && !monitor && !outline && !forge && !setup) return undefined;
  const guide = has(READ_TOOL_GUIDE);
  return [
    "PwrAgent capabilities.",
    ...(handoff ? ["Delegate scoped work to another PwrAgent thread with handoff_task."] : []),
    ...(monitor ? [monitorInstruction] : []),
    ...(outline ? ["Use file_outline to locate symbols in a source file before reading selected lines."] : []),
    ...(forge ? [forge] : []),
    ...(setup ? ["Local setup starts with setup_discover, even without an Agent. Only the operator approves."] : []),
    ...(setup && guide && handoff
      ? ["Before PR Late UI or workflow edits, check the design handoff in pwragent-factory-project-setup (skill://factory-project-setup/SKILL.md)."]
      : []),
    ...(route === "codex" || route === "codexDirect"
      ? ["For wait or write_stdin on running commands or cells, avoid tiny yields (5000ms or less) or repeated empty polls; pass large yield_time_ms (60000-300000ms) or use a durable wait/monitor."]
      : []),
    searchInstructions[route],
    ...(guide ? ["Use read_tool_guide for workflow guidance."] : []),
    "For an inline chart, save self-contained offline .html in the workspace. On its own line write ::visualize immediately followed by JSON with absolute path and optional title.",
    ...(skills && guide ? [skills] : []),
  ].join(" ");
}
