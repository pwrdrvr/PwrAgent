import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, open, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { resolveBundledClaudeExecutable } from "./claude-bundled-executable";
import { buildPwrAgentChildProcessEnv } from "../child-process-env";
import { claudeUserSettingsPath, readClaudeGatewayUrl, supportsClaudeGatewaySignIn } from "./claude-gateway";

const runFile = promisify(execFile);

export const CLAUDE_SETUP_INSTRUCTIONS =
  "Install Claude Code from https://code.claude.com/docs/en/setup, then run `claude auth login` in your terminal.";

// Never put the sign-in command in these. For the bundled CLI it is an
// absolute path inside the app bundle; the Claude Settings pane shows it
// with a Copy button.
export const CLAUDE_SIGN_IN_REQUIRED =
  "Claude Code sign-in required. Sign in from Settings → AI Providers → Claude.";
export const CLAUDE_SIGN_IN_UNVERIFIED =
  "Could not verify the Claude Code sign-in. Check Settings → AI Providers → Claude.";

export type ClaudeInstallation = {
  executable?: string;
  source?: "system" | "bundled";
  version?: string;
  loginCommand?: string;
  authStatus: "signed-in" | "sign-in-required" | "unknown";
  authMethod?: "api-key" | "claude-account" | "gateway" | "external";
  /** The gateway Claude Code's user settings name for sign-in. */
  gatewayUrl?: string;
  /** The selected Claude Code can run the gateway sign-in for PwrAgent. */
  gatewaySignIn?: boolean;
  message?: string;
};

export function isClaudeInstallationAvailable(installation: ClaudeInstallation): boolean {
  return Boolean(installation.executable) && installation.authStatus !== "sign-in-required";
}

/**
 * Which context window Claude models run with. `1m` keeps Claude Code's own
 * default: models with a native 1M window use it, and the picker offers the
 * `[1m]` variant of Opus 4.6 and Sonnet 4.6. `standard` sets
 * `CLAUDE_CODE_DISABLE_1M_CONTEXT`, which drops those variants and runs every
 * model at its standard window.
 */
export type ClaudeContextWindowPreference = "1m" | "standard";

/** The CLI owns authentication. Never supply an application credential fallback. */
export function claudeEnvironment(
  env: NodeJS.ProcessEnv,
  options: { contextWindow?: ClaudeContextWindowPreference } = {},
): NodeJS.ProcessEnv {
  const result = buildPwrAgentChildProcessEnv(env);
  for (const key of [
    "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR", "CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
    // Marks what a Claude session's command started. A PwrAgent started by one
    // would pass it to every MCP server, and `ThreadServers` would list them.
    "CLAUDE_CODE_CHILD_SESSION",
  ]) {
    delete result[key];
  }
  // PwrAgent renders typed review findings, so `/code-review` runs inline and
  // reports them through the ReportFindings tool. Without this, the CLI forks
  // the review and returns its findings as plain text.
  result.CLAUDE_CODE_REPORT_FINDINGS = "1";
  // Claude reports `session_state_changed` only when asked. Its `idle` is the
  // authoritative end of work, after any background agents have reported.
  result.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = "1";
  // Claude Code leaves its Artifact tools (`/design`, `/slides`) off in SDK
  // hosts unless asked. The operator's own value, including `0`, wins, and
  // the CLI still honors CLAUDE_CODE_DISABLE_ARTIFACT, `enableArtifact` and
  // permission rules.
  result.CLAUDE_CODE_ARTIFACT ??= "1";
  // A first publish opens the browser by default. A background thread should
  // not, so the transcript row carries the link instead.
  result.CLAUDE_CODE_ARTIFACT_AUTO_OPEN ??= "0";
  // A gateway's own model list reaches the picker only when asked: without
  // this, Claude Code skips the gateway's `GET /v1/models` and offers its
  // short built-in list. The operator's own value, including `0`, wins.
  result.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY ??= "1";
  // Every Bash call starts in the thread's directory. Without this, a `cd`
  // persists into later calls, the model cannot see where the shell is, and
  // it starts prefixing each command with an absolute `cd`. The operator's
  // own value, including `0`, wins.
  result.CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR ??= "1";
  if (options.contextWindow === "standard") result.CLAUDE_CODE_DISABLE_1M_CONTEXT ??= "1";
  return result;
}

export async function resolveClaudeExecutable(options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
  /** Also search the usual install directories that may be missing from PATH. */
  includeInstallDirectories?: boolean;
  resolveCandidate?: (candidate: string) => Promise<string | undefined>;
} = {}): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const paths = platform === "win32" ? path.win32 : path.posix;
  const home = options.homeDir ?? os.homedir();
  const pathValue = Object.entries(env).find(([key]) => key.toUpperCase() === "PATH")?.[1] ?? "";
  const directories = [
    ...pathValue.split(platform === "win32" ? ";" : ":").filter(Boolean),
    ...(options.includeInstallDirectories === false ? [] : [
      paths.join(home, ".local", "bin"),
      ...(platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin"]),
    ]),
  ];
  const resolveCandidate = options.resolveCandidate ?? (async (candidate: string) => {
    try {
      const resolved = await realpath(candidate);
      if (!(await stat(resolved)).isFile()) return undefined;
      await access(resolved, platform === "win32" ? constants.F_OK : constants.X_OK);
      return resolved;
    } catch {
      return undefined;
    }
  });
  for (const directory of new Set(directories)) {
    // Never hand a Windows shell shim to the SDK. Resolve npm installations
    // through their official package entry, or the native install's .exe.
    const candidates = platform === "win32"
      ? [
          paths.join(directory, "claude.exe"),
          paths.join(directory, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"),
          paths.join(directory, "node_modules", "@anthropic-ai", "claude-code", "cli.js"),
        ]
      : [paths.join(directory, "claude")];
    for (const candidate of candidates) {
      const resolved = await resolveCandidate(candidate);
      if (resolved && !/\.(cmd|bat|ps1)$/i.test(resolved)) return resolved;
    }
  }
  return undefined;
}

export function parseClaudeVersion(output: string): string | undefined {
  return /^\s*(\d+\.\d+\.\d+)\s+\(Claude Code\)\s*$/.exec(output)?.[1];
}

function compareVersions(left: string, right: string): number {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function supportsClaudeMcpInitialize(version: string | undefined): boolean {
  // The SDK supports this transport with its bundled CLI or newer.
  return version !== undefined && compareVersions(version, "2.1.330") >= 0;
}

export async function isClaudeMachOExecutable(executable: string): Promise<boolean> {
  try {
    const file = await open(executable, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const header = Buffer.alloc(4);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      // Native 64-bit Mach-O and universal binaries, in either byte order.
      return bytesRead === header.length && [0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]
        .includes(header.readUInt32BE(0));
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

export function supportsClaudeThinkingDisplay(version: string | undefined): boolean {
  // SDK 0.3.321's own `thinking.display` option emits `--thinking-display`,
  // so its CLI accepts it. An older CLI rejects the unknown option and fails
  // every turn.
  return version !== undefined && compareVersions(version, "2.1.321") >= 0;
}

async function runClaude(command: string, args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal,
  options?: { timeout: number; cwd: string }): Promise<string> {
  signal?.throwIfAborted();
  const isScript = /\.(c?js|mjs)$/i.test(command);
  const operation = runFile(isScript ? process.execPath : command,
    [...(isScript ? [command] : []), ...args], {
      env: isScript ? { ...env, ELECTRON_RUN_AS_NODE: "1" } : env,
      timeout: options?.timeout ?? 10_000, cwd: options?.cwd, maxBuffer: 64 * 1024, windowsHide: true, signal,
    });
  const closed = new Promise<void>((resolve) => operation.child.once("close", () => resolve()));
  try {
    return (await operation).stdout;
  } finally {
    // execFile abort rejects before process/stdio close on Windows.
    await closed;
  }
}

export async function signInWithClaudeCode(executable: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<void> {
  try {
    // Claude opens its own browser authorization flow. Its output can contain
    // a one-time authorization URL, so keep it out of IPC and logs.
    await runClaude(executable, ["auth", "login"], env, signal, { timeout: 180_000, cwd: os.homedir() });
  } catch {
    if (signal.aborted) {
      const cancelled = new Error("Claude Code sign-in was cancelled.");
      cancelled.name = "AbortError";
      throw cancelled;
    }
    // The child error includes its output. Expose only the recovery step.
    throw new Error("Claude Code sign-in did not finish. Try again or run the sign-in command in your terminal.");
  }
}

export async function signOutOfClaudeCode(executable: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<void> {
  try {
    await runClaude(executable, ["auth", "logout"], env, signal, { timeout: 30_000, cwd: os.homedir() });
  } catch {
    throw new Error("Claude Code could not sign out. Run `claude auth logout` in your terminal.");
  }
}

export async function selectClaudeExecutable(options: {
  system?: string;
  bundled?: string;
  readVersion: (executable: string) => Promise<string>;
}): Promise<Pick<ClaudeInstallation, "executable" | "source" | "version">> {
  const probe = async (file?: string) => {
    if (!file) return undefined;
    try { return parseClaudeVersion(await options.readVersion(file)); }
    catch { return undefined; }
  };
  const [systemVersion, bundledVersion] = await Promise.all([probe(options.system), probe(options.bundled)]);
  if (options.bundled && bundledVersion
    && (!options.system || !systemVersion || compareVersions(systemVersion, bundledVersion) < 0)) {
    return { executable: options.bundled, source: "bundled", version: bundledVersion };
  }
  if (options.system) return { executable: options.system, source: "system", version: systemVersion };
  return {};
}

export function claudeLoginCommand(executable: string, platform: NodeJS.Platform = process.platform): string {
  // A command for the user to paste in a terminal, never executed by PwrAgent.
  const quoted = "'" + executable.replaceAll("'", platform === "win32" ? "''" : "'\"'\"'") + "'";
  return `${platform === "win32" ? "& " : ""}${quoted} auth login`;
}

export async function inspectClaudeInstallation(options: {
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  resolveExecutable?: () => Promise<string | undefined>;
  resolveBundledExecutable?: () => Promise<string | undefined>;
  readVersion?: (executable: string, env: NodeJS.ProcessEnv) => Promise<string>;
  readAuthStatus?: (executable: string, env: NodeJS.ProcessEnv) => Promise<string>;
  readGatewayUrl?: (env: NodeJS.ProcessEnv) => Promise<string | undefined>;
} = {}): Promise<ClaudeInstallation> {
  options.signal?.throwIfAborted();
  const env = claudeEnvironment(options.env ?? process.env);
  const [system, bundled] = await Promise.all([
    (options.resolveExecutable ?? (() => resolveClaudeExecutable({ env })))(),
    (options.resolveBundledExecutable ?? resolveBundledClaudeExecutable)(),
  ]);
  options.signal?.throwIfAborted();
  const selected = await selectClaudeExecutable({ system, bundled,
    readVersion: (executable) => (options.readVersion ?? ((file, launchEnv) => runClaude(file, ["--version"], launchEnv, options.signal)))(executable, env),
  });
  options.signal?.throwIfAborted();
  const executable = selected.executable;
  if (!executable) return { authStatus: "unknown", message: CLAUDE_SETUP_INSTRUCTIONS };
  const loginCommand = selected.source === "bundled" ? claudeLoginCommand(executable) : "claude auth login";
  const gatewayUrl = await (options.readGatewayUrl ?? ((launchEnv) => readClaudeGatewayUrl(claudeUserSettingsPath(launchEnv))))(env)
    .catch(() => undefined);
  const installation = {
    ...selected, loginCommand,
    ...(gatewayUrl ? { gatewayUrl } : {}),
    ...(supportsClaudeGatewaySignIn(selected.version) ? { gatewaySignIn: true } : {}),
  };
  try {
    const readAuthStatus = options.readAuthStatus ?? (async (command, launchEnv) => {
      return await runClaude(command, ["auth", "status", "--json"], launchEnv, options.signal).catch((error: unknown) => {
        // Logged-out status may exit nonzero with valid JSON. Retain only the
        // status fields below, never raw output, account identifiers, or credentials.
        if (error && typeof error === "object" && "stdout" in error
          && typeof error.stdout === "string" && error.stdout.trim()) return error.stdout;
        throw error;
      });
    });
    const status: unknown = JSON.parse(await readAuthStatus(executable, env));
    if (status && typeof status === "object" && "loggedIn" in status
      && typeof status.loggedIn === "boolean") {
      // Project only a known authentication category. The CLI owns credentials;
      // loggedIn does not prove subscription access or a positive API balance.
      const authMethod = "authMethod" in status && status.authMethod === "api_key"
        ? "api-key" as const
        : "authMethod" in status && status.authMethod === "claude.ai"
          ? "claude-account" as const
          : "apiProvider" in status && status.apiProvider === "gateway"
            ? "gateway" as const
            : "apiProvider" in status && typeof status.apiProvider === "string"
              && ["bedrock", "vertex", "foundry", "anthropicAws", "anthropicGoogleCloud", "mantle"].includes(status.apiProvider)
              ? "external" as const
              : undefined;
      return { ...installation, authStatus: status.loggedIn ? "signed-in" : "sign-in-required",
        ...(status.loggedIn && authMethod ? { authMethod } : {}),
        ...(!status.loggedIn ? { message: CLAUDE_SIGN_IN_REQUIRED } : {}),
      };
    }
  } catch {
    // Older CLI versions may not implement auth status. Do not claim login.
  }
  options.signal?.throwIfAborted();
  return { ...installation, authStatus: "unknown",
    message: CLAUDE_SIGN_IN_UNVERIFIED,
  };
}
