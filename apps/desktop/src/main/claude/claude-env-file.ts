import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isBlockedCapturedShellEnvironmentKey } from "@pwragent/owner-core/agent-setup-variables";
import { getMainLogger } from "../log";

const claudeEnvFileLog = getMainLogger("pwragent:claude-env-file");

const POSIX_ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Shell functions defined by interactive version-manager shims (for example
 * oh-my-zsh's lazy `nvm` plugin). Claude Code's shell snapshot captures these
 * functions, and shell functions take precedence over `PATH`, silently
 * re-sourcing `nvm.sh` onto the default alias instead of the hydrated `.nvmrc`.
 */
export const CLAUDE_LAZY_SHIM_FUNCTIONS = [
  "_omz_nvm_load",
  "nvm",
  "node",
  "npm",
  "npx",
  "pnpm",
  "pnpx",
  "yarn",
  "corepack",
] as const;

export type ClaudeEnvFileHandle = {
  filePath: string;
  cleanup: () => void;
};

function quotePosixShellSingle(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Build a POSIX shell script for `CLAUDE_ENV_FILE`. Claude Code sources this
 * file after its shell snapshot and before every Bash tool command, so
 * clearing lazy version-manager functions and re-exporting the hydrated
 * variables here ensures the project's toolchain survives macOS `path_helper`,
 * `brew shellenv`, and oh-my-zsh lazy `nvm` wrappers.
 *
 * `unsetNames` are variables that hold a Settings vault value in Claude
 * Code's own process. They are unset first, so a command never inherits one;
 * the operator's own files and the thread's environment may still set them.
 */
export function buildClaudeEnvFileScript(
  shellEnvironment: Record<string, string> | undefined,
  inheritedEnvFile?: string,
  unsetNames: readonly string[] = [],
): string | undefined {
  const unset = [...new Set(unsetNames.filter((name) => POSIX_ENV_NAME_PATTERN.test(name)))].sort();
  const entries = Object.entries(shellEnvironment ?? {})
    .filter(([key, value]) =>
      key !== "CLAUDE_ENV_FILE"
      && POSIX_ENV_NAME_PATTERN.test(key)
      && typeof value === "string"
      && !value.includes("\0")
      && !isBlockedCapturedShellEnvironmentKey(key),
    )
    .sort(([left], [right]) => left.localeCompare(right));
  if (entries.length === 0 && unset.length === 0) {
    return undefined;
  }

  const lines: string[] = [
    "# PwrAgent hydrated shell environment for Claude Code",
  ];
  if (unset.length) lines.push(`unset ${unset.join(" ")}`);
  const inherited = inheritedEnvFile?.trim();
  if (inherited && !inherited.includes("\0")) {
    const quotedInherited = quotePosixShellSingle(inherited);
    lines.push(`[ -r ${quotedInherited} ] && . ${quotedInherited}`);
  }
  // With no hydrated environment the shell keeps its own toolchain.
  if (entries.length === 0) return `${lines.join("\n")}\n`;

  const shims = CLAUDE_LAZY_SHIM_FUNCTIONS.join(" ");
  lines.push(
    'if [ -n "${ZSH_VERSION:-}" ]; then',
    `  for _pwr_fn in ${shims}; do`,
    '    unfunction "$_pwr_fn" 2>/dev/null || true',
    "  done",
    "  unset _pwr_fn",
    'elif [ -n "${BASH_VERSION:-}" ]; then',
    `  for _pwr_fn in ${shims}; do`,
    '    unset -f "$_pwr_fn" 2>/dev/null || true',
    "  done",
    "  unset _pwr_fn",
    "fi",
  );

  for (const [key, value] of entries) {
    lines.push(`export ${key}=${quotePosixShellSingle(value)}`);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Materialize a private (`0700` dir / `0600` file) `CLAUDE_ENV_FILE` for one
 * hydrated POSIX Claude Code session. Call `cleanup()` when the session exits.
 */
export function createClaudeEnvFile(
  shellEnvironment: Record<string, string> | undefined,
  options: {
    inheritedEnvFile?: string;
    /** Variables to unset for every command; see `buildClaudeEnvFileScript`. */
    unsetNames?: readonly string[];
    platform?: NodeJS.Platform;
    tempRoot?: string;
  } = {},
): ClaudeEnvFileHandle | undefined {
  if ((options.platform ?? process.platform) === "win32") {
    return undefined;
  }
  const script = buildClaudeEnvFileScript(shellEnvironment, options.inheritedEnvFile, options.unsetNames);
  if (!script) {
    return undefined;
  }

  let dirPath: string | undefined;
  try {
    dirPath = mkdtempSync(path.join(options.tempRoot ?? os.tmpdir(), "pwragent-claude-env-"));
    const filePath = path.join(dirPath, "env.sh");
    writeFileSync(filePath, script, { encoding: "utf8", mode: 0o600 });
    let cleaned = false;
    return {
      filePath,
      cleanup: () => {
        if (cleaned) return;
        cleaned = true;
        try {
          rmSync(dirPath!, { recursive: true, force: true });
        } catch (error) {
          claudeEnvFileLog.warn("Could not remove Claude env file directory", {
            dirPath,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    };
  } catch (error) {
    if (dirPath) {
      try { rmSync(dirPath, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
    }
    claudeEnvFileLog.warn("Could not stage Claude env file", {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
