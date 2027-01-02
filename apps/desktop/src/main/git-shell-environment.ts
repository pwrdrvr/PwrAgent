import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  bundledGitConfigDirectory,
  isInsideDirectory,
  isPwrAgentGitPath,
  operatorSystemConfig,
} from "./bundled-git";

const runtimeKeys = ["LOCAL_GIT_DIRECTORY", "GIT_EXEC_PATH", "GIT_TEMPLATE_DIR", "PREFIX", "GIT_SSL_CAINFO"];
const launchers = new Set<string>();

export function gitShellLauncherRoot(): string {
  return path.join(bundledGitConfigDirectory(), "shell");
}

function quote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** A login shell can reorder PATH after launch. Only the PATH entry that
 * actually runs our Git may export its overrides. Keep the real bin and
 * helper directories on PATH for git-lfs and the other bundled tools. */
function gitLauncher(root: string, overrides: Record<string, string>): string {
  const script = [
    "#!/bin/sh",
    ...Object.entries(overrides).map(([key, value]) => `export ${key}=${quote(value)}`),
    `exec ${quote(path.join(root, "bin", "git"))} "$@"`,
    "",
  ].join("\n");
  const hash = createHash("sha256").update(script).digest("hex").slice(0, 16);
  const directory = path.join(gitShellLauncherRoot(), hash);
  if (launchers.has(directory)) return directory;
  // Other instances can already be using the same launcher.
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = path.join(directory, `git-${randomUUID()}`);
  writeFileSync(temporary, script, { mode: 0o700, flag: "wx" });
  renameSync(temporary, path.join(directory, "git"));
  launchers.add(directory);
  return directory;
}

/** Project the host's Git selection onto a shell PATH, including a PATH
 * restored from workspace setup. Never copy the rest of the host environment
 * into a captured shell policy. */
export function gitShellEnvironment(
  source: NodeJS.ProcessEnv,
  runtime = source,
): NodeJS.ProcessEnv {
  const env = { ...source };
  const overrides: Record<string, string> = {};
  for (const key of runtimeKeys) {
    const value = runtime[key];
    if (value && isPwrAgentGitPath(value)) overrides[key] = value;
    if (env[key] && (env[key] === overrides[key] || isPwrAgentGitPath(env[key]))) delete env[key];
  }
  const root = overrides.LOCAL_GIT_DIRECTORY;
  // Setup may have captured an older selection. Retain the relative order
  // of the user's tools and only reinsert the current launcher's directory.
  if (source !== runtime && env.PATH) {
    const launcherRoot = gitShellLauncherRoot();
    env.PATH = env.PATH.split(path.delimiter)
      .filter((entry) => entry && !isInsideDirectory(launcherRoot, entry)
        && (!isPwrAgentGitPath(entry) || (root && isInsideDirectory(root, entry))))
      .join(path.delimiter);
  }
  if (!root) return env;
  const systemConfig = runtime.GIT_CONFIG_SYSTEM;
  if (systemConfig) {
    const operatorConfig = operatorSystemConfig(root, systemConfig);
    if (operatorConfig !== systemConfig) {
      overrides.GIT_CONFIG_SYSTEM = systemConfig;
      if (env.GIT_CONFIG_SYSTEM === systemConfig) {
        if (operatorConfig) env.GIT_CONFIG_SYSTEM = operatorConfig;
        else delete env.GIT_CONFIG_SYSTEM;
      }
    }
  }

  // MinGit's cmd/git.exe is itself a relocatable launcher.
  if (process.platform !== "win32" && env.PATH) {
    const entries = env.PATH.split(path.delimiter);
    const bin = path.join(root, "bin");
    const index = entries.findIndex((entry) => entry === bin || entry === runtime.GIT_EXEC_PATH);
    if (index >= 0) {
      try {
        entries.splice(index, 0, gitLauncher(root, overrides));
        env.PATH = entries.join(path.delimiter);
      } catch {
        // A read-only profile must not block Codex startup. Leave Git to
        // resolve its native layout without exporting overrides to the shell.
      }
    }
  }
  return env;
}
