/**
 * electron-vite uses this to tell PwrAgent's own Electron main process where
 * its development renderer lives. Passing that endpoint to an unrelated
 * Electron app makes that app load PwrAgent's renderer instead of its bundle.
 */
export const ELECTRON_RENDERER_URL_ENV = "ELECTRON_RENDERER_URL";

/**
 * Merge environment layers for a process outside PwrAgent. Later layers keep
 * their normal override behavior, then PwrAgent-private renderer state is
 * removed last so no merge order can reintroduce it.
 *
 * Mutates `target` to support the long-lived hydrated environment objects in
 * DesktopSettingsService. Call `buildPwrAgentChildProcessEnv` for a new object.
 */
export function mergePwrAgentChildProcessEnv(
  target: NodeJS.ProcessEnv,
  ...sources: Array<NodeJS.ProcessEnv | undefined>
): NodeJS.ProcessEnv {
  for (const source of sources) {
    if (source) {
      Object.assign(target, source);
    }
  }
  for (const key of Object.keys(target)) {
    // Windows environment names are case-insensitive. Deleting every casing is
    // harmless on POSIX and keeps the boundary correct on all supported hosts.
    if (key.toUpperCase() === ELECTRON_RENDERER_URL_ENV) {
      delete target[key];
    }
  }
  return target;
}

export function buildPwrAgentChildProcessEnv(
  ...sources: Array<NodeJS.ProcessEnv | undefined>
): NodeJS.ProcessEnv {
  return mergePwrAgentChildProcessEnv({}, ...sources);
}

/**
 * Names the thread that a command or terminal runs for. A server it starts
 * keeps this after the shell exits, which is how `ThreadServers` finds it.
 */
export function threadProcessEnv(thread: { backend: string; threadId: string }): Record<string, string> {
  return { PWRAGENT_BACKEND: thread.backend, PWRAGENT_THREAD_ID: thread.threadId };
}

/**
 * Set on an agent CLI that already carries its thread's names, as Claude's
 * does. Windows has no process group to tell the CLI's commands from its MCP
 * servers, so there a server counts only if the CLI marked it as a command.
 */
export const AGENT_CLI_ENV = "PWRAGENT_AGENT_CLI";

function isParentDevRunnerEnvKey(upperKey: string): boolean {
  return (
    upperKey === "NODE_ENV" ||
    upperKey === "NODE_ENV_ELECTRON_VITE" ||
    upperKey === "INIT_CWD" ||
    upperKey === "NPM_EXECPATH" ||
    upperKey === "NPM_NODE_EXECPATH" ||
    upperKey === "NPM_COMMAND" ||
    // pnpm exports every resolved .npmrc setting as npm_config_*; a setup
    // script that wants one can still export it.
    upperKey.startsWith("NPM_CONFIG_") ||
    upperKey.startsWith("NPM_LIFECYCLE_") ||
    upperKey.startsWith("NPM_PACKAGE_")
  );
}

function isParentElectronRuntimeEnvKey(upperKey: string): boolean {
  return (
    upperKey.startsWith("ELECTRON_") ||
    upperKey === "VITE_DEV_SERVER_URL" ||
    upperKey.startsWith("MAIN_VITE_") ||
    upperKey.startsWith("PRELOAD_VITE_") ||
    upperKey.startsWith("RENDERER_VITE_")
  );
}

/**
 * Strip PwrAgent's own Electron runtime and parent `pnpm dev` / npm lifecycle
 * variables so spawned setup commands and client-hosted terminals do not
 * inherit dev-runner state.
 */
export function stripParentPwrAgentDevAndElectronEnv(
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const sanitized = buildPwrAgentChildProcessEnv(env);
  for (const key of Object.keys(sanitized)) {
    const upperKey = key.toUpperCase();
    if (
      isParentElectronRuntimeEnvKey(upperKey)
      || isParentDevRunnerEnvKey(upperKey)
    ) {
      delete sanitized[key];
    }
  }
  return sanitized;
}
