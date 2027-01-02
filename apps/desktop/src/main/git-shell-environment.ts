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
function gitLauncher(root: string, overrides: Record<string, string>, operatorConfig?: string): string {
  const script = [
    "#!/bin/sh",
    ...Object.entries(overrides).map(([key, value]) => {
      // An explicit empty value counts as set. The operator config exposed
      // to other Git installations is already included by our generated one.
      const inherited = key === "GIT_CONFIG_SYSTEM" && operatorConfig
        ? ` || [ "$GIT_CONFIG_SYSTEM" = ${quote(operatorConfig)} ]`
        : "";
      return `if [ "\${${key}+x}" != x ]${inherited}; then export ${key}=${quote(value)}; fi`;
    }),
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

/** A capture may contain a pruned release or a launcher left by setup.
 * Replace the whole group at its first slot. A PATH that excluded our Git
 * entirely stays that way. */
function restoreGitPath(captured: string, runtime: NodeJS.ProcessEnv, root: string | undefined): string {
  const launcherRoot = gitShellLauncherRoot();
  const entries: string[] = [];
  let position: number | undefined;
  for (const entry of captured.split(path.delimiter)) {
    if (!entry) continue;
    if (isInsideDirectory(launcherRoot, entry) || isPwrAgentGitPath(entry)) {
      position ??= entries.length;
    } else {
      entries.push(entry);
    }
  }
  if (position !== undefined && root) {
    const current = (runtime.PATH ?? "").split(path.delimiter)
      .filter((entry) => entry && isInsideDirectory(root, entry));
    entries.splice(position, 0, ...current);
  }
  return entries.join(path.delimiter);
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
  if (source !== runtime && env.PATH) {
    env.PATH = restoreGitPath(env.PATH, runtime, root);
  }
  // MinGit's native launcher resolves its own helpers, but it cannot
  // discover PwrAgent's generated system config with the LFS filters.
  if (!root || process.platform === "win32") return env;
  const systemConfig = runtime.GIT_CONFIG_SYSTEM;
  const operatorConfig = systemConfig ? operatorSystemConfig(root, systemConfig) : undefined;
  if (systemConfig && operatorConfig !== systemConfig) {
    overrides.GIT_CONFIG_SYSTEM = systemConfig;
    if (env.GIT_CONFIG_SYSTEM === systemConfig) {
      if (operatorConfig) env.GIT_CONFIG_SYSTEM = operatorConfig;
      else delete env.GIT_CONFIG_SYSTEM;
    }
  }

  if (env.PATH) {
    const entries = env.PATH.split(path.delimiter);
    const bin = path.join(root, "bin");
    const index = entries.findIndex((entry) => entry === bin || entry === runtime.GIT_EXEC_PATH);
    if (index >= 0) {
      try {
        entries.splice(index, 0, gitLauncher(root, overrides, operatorConfig));
        env.PATH = entries.join(path.delimiter);
      } catch {
        // A read-only profile must not block Codex startup. Leave Git to
        // resolve its native layout without exporting overrides to the shell.
      }
    }
  }
  return env;
}
