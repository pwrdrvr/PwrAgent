import type { CodexThreadEnvironmentRuntime } from "@pwragent/shared/contracts/normalized-app-server";

const BLOCKED_CAPTURED_SHELL_ENV_EXACT_KEYS = new Set([
  "BASH_ENV",
  "BASHOPTS",
  "ENV",
  "IFS",
  "INIT_CWD",
  "NODE_ENV",
  "NODE_ENV_ELECTRON_VITE",
  "NODE_EXTRA_CA_CERTS",
  "NODE_OPTIONS",
  "NPM_COMMAND",
  "NPM_CONFIG_NODE_GYP",
  "NPM_CONFIG_USER_AGENT",
  "NPM_EXECPATH",
  "NPM_NODE_EXECPATH",
  "PROMPT_COMMAND",
  "SHELLOPTS",
  "ZDOTDIR",
]);

const BLOCKED_CAPTURED_SHELL_ENV_PREFIXES = [
  "ANTHROPIC_",
  "CLAUDE_",
  "CODEX_",
  "DYLD_",
  "ELECTRON_",
  "GEMINI_",
  "GROK_",
  "LD_",
  "NPM_LIFECYCLE_",
  "NPM_PACKAGE_",
  "OPENAI_",
  "PWRAGENT_",
  "XAI_",
] as const;

/**
 * Keys that must never survive setup-script capture or hydrated-environment
 * replay into agent process or tool environments: secrets, dynamic-loader/shell
 * hijack hooks, harness control variables, and parent `pnpm dev` / npm
 * lifecycle noise.
 */
export function isBlockedCapturedShellEnvironmentKey(key: string): boolean {
  const upperKey = key.toUpperCase();
  if (
    upperKey.includes("TOKEN") ||
    upperKey.includes("SECRET") ||
    upperKey.includes("PASSWORD") ||
    upperKey.includes("PASSWD") ||
    upperKey.includes("AUTH") ||
    upperKey.includes("CREDENTIAL") ||
    upperKey.includes("COOKIE") ||
    upperKey.includes("KEY")
  ) {
    return true;
  }
  if (BLOCKED_CAPTURED_SHELL_ENV_EXACT_KEYS.has(upperKey)) {
    return true;
  }
  return BLOCKED_CAPTURED_SHELL_ENV_PREFIXES.some((prefix) =>
    upperKey.startsWith(prefix),
  );
}

/**
 * Filter a captured or persisted `shellEnvironment` map through the canonical
 * blocked-key denylist, returning `undefined` when no valid entries remain.
 */
export function filterAllowedCapturedShellEnvironment(
  shellEnvironment: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!shellEnvironment) {
    return undefined;
  }
  const filtered: Record<string, string> = {};
  for (const [key, value] of Object.entries(shellEnvironment)) {
    if (
      typeof key !== "string"
      || key.length === 0
      || key.includes("=")
      || typeof value !== "string"
      || value.includes("\0")
      || isBlockedCapturedShellEnvironmentKey(key)
    ) {
      continue;
    }
    filtered[key] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

/**
 * The shell variables an environment's setup captured (PATH, NVM_DIR, ...),
 * as an agent may receive them. Every provider that takes environment
 * variables at thread or turn start reads them through here, so the profile's
 * `general.pass_setup_variables_to_agents` opt-out and blocked-key denylist
 * hold for all of them. Setup itself, and Run actions, read the runtime
 * directly and are unaffected.
 */
export function setupVariablesForAgent(
  runtime: CodexThreadEnvironmentRuntime | undefined,
  passToAgents: boolean,
): Record<string, string> | undefined {
  if (!passToAgents || runtime?.executionTarget !== "local") {
    return undefined;
  }
  return filterAllowedCapturedShellEnvironment(runtime.shellEnvironment);
}

/** `runtime` without its captured variables, when the agent may not have them. */
export function withAgentSetupVariablePolicy<
  T extends CodexThreadEnvironmentRuntime | undefined,
>(runtime: T, passToAgents: boolean): T {
  if (passToAgents || !runtime?.shellEnvironment) {
    return runtime;
  }
  const { shellEnvironment: _withheld, ...rest } = runtime;
  return rest as T;
}
