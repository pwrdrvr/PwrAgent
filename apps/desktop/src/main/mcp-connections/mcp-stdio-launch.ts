import { spawn, type SpawnOptions } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type { Readable, Writable } from "node:stream";
import { createCommandInvocation } from "@pwrdrvr/agent-transport";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import {
  MCP_STDIO_ENV_NAME_PATTERN,
  MCP_STDIO_LIMITS,
  type McpStdioLaunch,
  type McpStdioLaunchInput,
  type McpStdioTestProblem,
} from "@pwragent/shared/contracts/mcp-connections";
import { pathIsExecutable, resolveCommandOnPath } from "../settings/command-discovery";
import { terminateOwnedProcessTree, type OwnedChildProcess } from "../process-tree";
import { isMcpError, loadedMcpTypes, mcpSharedStdio } from "./mcp-sdk";
import {
  describeOversizedMcpMessage,
  McpStdioFrameReader,
  scanOversizedMessageEnvelope,
  type McpStdioFrame,
} from "./mcp-stdio-frames";

/** How long a server gets to exit after its stdin closes, then per signal. */
const STDIN_CLOSE_GRACE_MS = 1_000;
const TERMINATE_GRACE_MS = 2_000;
const FORCE_TERMINATE_MS = 2_000;
/** The end of a server's stderr kept for an actionable startup error. */
const OUTPUT_TAIL_BYTES = 4_096;
/** Shown in place of a stored secret wherever server output is displayed. */
const SECRET_MASK = "••••";

/**
 * Variables a local command inherits from PwrAgent's own environment.
 *
 * Everything else in PwrAgent's environment -- tokens for other tools, cloud
 * credentials, the operator's shell exports -- stays out unless the operator
 * lists it on the connection. PATH comes from the login shell rather than the
 * app process, so `npx`, `uvx` and `#!/usr/bin/env node` resolve the way they
 * do in a terminal.
 */
const INHERITED_POSIX = [
  "HOME", "LOGNAME", "USER", "SHELL", "TERM", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "XDG_RUNTIME_DIR",
];
const INHERITED_WINDOWS = [
  "APPDATA", "COMSPEC", "HOMEDRIVE", "HOMEPATH", "LOCALAPPDATA", "PATHEXT",
  "PROCESSOR_ARCHITECTURE", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)",
  "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "USERNAME", "USERPROFILE", "WINDIR",
];

/**
 * A message from a local server over PwrAgent's per-message limit. It was
 * skipped; the stream stays framed and the connection stays up unless the
 * request it answered could not be named.
 */
export class McpStdioMessageTooLargeError extends Error {
  readonly reason = "message_too_large";

  constructor(
    readonly messageBytes: number,
    readonly limitBytes: number,
  ) {
    super(describeOversizedMcpMessage(messageBytes, limitBytes));
    this.name = "McpStdioMessageTooLargeError";
  }
}

/** A launch failure the operator can act on. `output` is masked server stderr. */
export class McpStdioLaunchError extends Error {
  constructor(
    readonly problem: McpStdioTestProblem,
    message: string,
    readonly output?: string,
  ) {
    super(message);
    this.name = "McpStdioLaunchError";
  }
}

export type NormalizedStdioInput = {
  mcpEvents?: boolean;
  command: string;
  args: string[];
  cwd?: string;
  env: Array<{ name: string; secret: boolean; value?: string }>;
};

/**
 * Validate a launch as submitted by Settings or a broker peer.
 *
 * Values are kept byte-for-byte apart from trimming the command, folder and
 * variable names: an argument with leading spaces is the operator's choice,
 * and nothing downstream reparses it.
 */
export function normalizeStdioLaunchInput(input: unknown): NormalizedStdioInput {
  const value = input && typeof input === "object" ? input as Partial<McpStdioLaunchInput> : {};
  const invalid = (message: string): never => {
    throw new McpStdioLaunchError("invalid", message);
  };
  const command = typeof value.command === "string" ? value.command.trim() : "";
  if (!command) invalid("Enter the command that starts the server.");
  if (command.length > MCP_STDIO_LIMITS.commandLength || command.includes("\0")) {
    invalid("That command is not a program name or path.");
  }
  if (!Array.isArray(value.args) || value.args.some((arg) => typeof arg !== "string")) {
    invalid("Arguments must be a list of text values.");
  }
  const args = value.args as string[];
  if (args.length > MCP_STDIO_LIMITS.args) invalid(`A server can take at most ${MCP_STDIO_LIMITS.args} arguments.`);
  if (args.some((arg) => arg.length > MCP_STDIO_LIMITS.argLength || arg.includes("\0"))) {
    invalid("An argument is too long or contains a null character.");
  }
  let cwd: string | undefined;
  if (value.cwd !== undefined && value.cwd !== null) {
    if (typeof value.cwd !== "string") invalid("The working folder must be a path.");
    const trimmed = (value.cwd as string).trim();
    if (trimmed) {
      if (!path.isAbsolute(trimmed)) invalid("The working folder must be a full path.");
      cwd = trimmed;
    }
  }
  const rawEnv = value.env ?? [];
  if (!Array.isArray(rawEnv)) invalid("Environment variables must be a list.");
  if (rawEnv.length > MCP_STDIO_LIMITS.env) invalid(`A server can take at most ${MCP_STDIO_LIMITS.env} variables.`);
  const seen = new Set<string>();
  const env = rawEnv.map((entry) => {
    const record = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    const name = typeof record.name === "string" ? record.name.trim() : "";
    if (!MCP_STDIO_ENV_NAME_PATTERN.test(name)) {
      invalid(`"${name || "(blank)"}" is not a valid variable name. Use letters, digits and underscores, not starting with a digit.`);
    }
    const key = process.platform === "win32" ? name.toUpperCase() : name;
    if (seen.has(key)) invalid(`${name} is listed twice.`);
    seen.add(key);
    const secret = record.secret === true;
    if (record.value !== undefined && typeof record.value !== "string") invalid(`${name} needs a text value.`);
    const text = record.value as string | undefined;
    if (text !== undefined && (text.length > MCP_STDIO_LIMITS.envValueLength || text.includes("\0"))) {
      invalid(`The value of ${name} is too long or contains a null character.`);
    }
    if (!secret && text === undefined) invalid(`${name} needs a value.`);
    return { name, secret, ...(text === undefined ? {} : { value: text }) };
  });
  return { command, args: [...args], ...(cwd ? { cwd } : {}), env, ...(value.mcpEvents === true ? { mcpEvents: true } : {}) };
}

/**
 * Turn what the operator typed into the absolute executable PwrAgent stores.
 *
 * A bare name is looked up on the login-shell PATH once, here; the stored
 * record holds the result, so a PATH change later cannot quietly substitute a
 * different program with the same name.
 */
export async function resolveStdioExecutable(
  command: string,
  searchEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  const hasSeparator = command.includes("/") || command.includes("\\");
  if (hasSeparator && !path.isAbsolute(command)) {
    throw new McpStdioLaunchError(
      "invalid",
      `Enter a program name such as npx, or a full path. "${command}" is relative to no folder PwrAgent can know.`,
    );
  }
  const candidate = hasSeparator ? command : await resolveCommandOnPath(command, searchEnv, platform);
  const shown = path.basename(command);
  if (!candidate) {
    throw new McpStdioLaunchError(
      "not_found",
      `PwrAgent can't find ${shown} on this computer. Enter its full path instead.`,
    );
  }
  let info;
  try {
    info = await stat(candidate);
  } catch {
    throw new McpStdioLaunchError("not_found", `Nothing is at ${candidate}. Check the path, or enter a program name.`);
  }
  if (!info.isFile()) {
    throw new McpStdioLaunchError("not_executable", `${candidate} is a folder, not a program.`);
  }
  if (platform !== "win32" && !(await pathIsExecutable(candidate))) {
    throw new McpStdioLaunchError("not_executable", `${candidate} is not executable by your account.`);
  }
  return candidate;
}

/** Look a variable up the way the platform does: case-insensitively on Windows. */
function readEnv(source: NodeJS.ProcessEnv, name: string, platform: NodeJS.Platform): string | undefined {
  if (platform !== "win32") return source[name];
  const key = Object.keys(source).find((candidate) => candidate.toUpperCase() === name);
  return key ? source[key] : undefined;
}

/**
 * The complete environment a local command starts with: the allowlist above
 * read from PwrAgent's process, PATH from the login shell with the command's
 * own folder first, the proxy variables every agent gets (Settings → Network
 * & Proxy, loopback already in `NO_PROXY`), then the connection's variables,
 * which win.
 */
export function buildStdioServerEnvironment(params: {
  processEnv: NodeJS.ProcessEnv;
  loginShellPath?: string;
  command: string;
  variables: Record<string, string>;
  /** Only proxy variables, from the shared host spawn environment. */
  proxyEnvironment?: Record<string, string>;
  platform?: NodeJS.Platform;
}): Record<string, string> {
  const platform = params.platform ?? process.platform;
  const env: Record<string, string> = {};
  for (const name of platform === "win32" ? INHERITED_WINDOWS : INHERITED_POSIX) {
    const value = readEnv(params.processEnv, name, platform);
    // A shell function exported into the environment is code, not data.
    if (value !== undefined && !value.startsWith("()")) env[name] = value;
  }
  const pathValue = params.loginShellPath ?? readEnv(params.processEnv, "PATH", platform);
  if (pathValue) env.PATH = pathValue;
  // The command's own folder first, so a `#!/usr/bin/env node` script finds
  // the runtime installed beside it. Uses `platform`'s path rules, not the
  // host's, like everything else here.
  const paths = platform === "win32" ? path.win32 : path.posix;
  if (paths.isAbsolute(params.command)) {
    const directory = paths.dirname(params.command);
    const entries = env.PATH ? env.PATH.split(paths.delimiter) : [];
    const present = entries.some((entry) => platform === "win32"
      ? entry.toLowerCase() === directory.toLowerCase()
      : entry === directory);
    if (!present) env.PATH = [directory, ...entries].join(paths.delimiter);
  }
  Object.assign(env, params.proxyEnvironment);
  for (const [name, value] of Object.entries(params.variables)) {
    if (platform === "win32") {
      for (const key of Object.keys(env)) {
        if (key.toUpperCase() === name.toUpperCase()) delete env[key];
      }
    }
    env[name] = value;
  }
  return env;
}

/** Replace every stored secret value in server output with a mask. */
export function maskSecrets(text: string, secrets: readonly string[]): string {
  let masked = text;
  // Longest first, so a secret that contains another is masked whole.
  for (const secret of [...secrets].filter((value) => value.length >= 4).sort((a, b) => b.length - a.length)) {
    masked = masked.split(secret).join(SECRET_MASK);
  }
  return masked;
}

function stripControlSequences(value: string): string {
  // ANSI CSI sequences and other C0 controls except tab and newline.
  // eslint-disable-next-line no-control-regex
  return value.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

/** What PwrAgent launches, with its secrets already resolved. */
export type ResolvedStdioLaunch = {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  /** Values to mask wherever this server's output is shown. */
  secrets: string[];
};

type StdioChildProcess = OwnedChildProcess & {
  pid?: number;
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
};

export type StdioSpawn = (command: string, args: string[], options: SpawnOptions) => StdioChildProcess;

/**
 * MCP over stdio, with PwrAgent owning the whole process tree.
 *
 * The SDK's `StdioClientTransport` signals only its direct child. `npx`,
 * `uvx` and `docker run` each start the real server as a grandchild, and on
 * macOS and Linux that grandchild outlives a SIGTERM sent to the wrapper. This
 * transport starts the server as the leader of its own process group and
 * stops the group, the same ownership the ACP and Codex transports use.
 */
export class OwnedStdioClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private child?: StdioChildProcess;
  private readonly frames: McpStdioFrameReader;
  // Set by start(), which loads the SDK's stdio message codec.
  private serializeMessage?: (message: JSONRPCMessage) => string;
  /** Ids of requests sent to the server and not answered yet. */
  private readonly outstanding = new Map<string, string | number>();
  private outputTail = "";
  private exit?: { code: number | null; signal: NodeJS.Signals | null };
  private closing?: Promise<void>;
  /** The group reap started when the server exited on its own. */
  private reaping?: Promise<void>;
  private closed = false;
  /** Set while start() loads the SDK, so a second call cannot spawn too. */
  private starting = false;

  constructor(
    private readonly launch: ResolvedStdioLaunch,
    private readonly spawnProcess: StdioSpawn = spawn as unknown as StdioSpawn,
    private readonly hooks: { onSpawn?: () => void; onExit?: () => void } = {},
    options: { maxMessageBytes?: number } = {},
  ) {
    this.frames = new McpStdioFrameReader(options.maxMessageBytes);
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  /** The process's exit, once it has exited. */
  get exitStatus(): { code: number | null; signal: NodeJS.Signals | null } | undefined {
    return this.exit;
  }

  /** The end of stderr, ANSI-stripped and with stored secrets masked. */
  output(): string {
    return maskSecrets(stripControlSequences(this.outputTail), this.launch.secrets).trim();
  }

  async start(): Promise<void> {
    if (this.child || this.starting || this.closed) throw new Error("This MCP server transport was already started.");
    this.starting = true;
    let stdio: Awaited<ReturnType<typeof mcpSharedStdio.load>>;
    try {
      stdio = await mcpSharedStdio.load();
    } finally {
      this.starting = false;
    }
    if (this.child || this.closed) throw new Error("This MCP server transport was already started.");
    const { deserializeMessage, serializeMessage } = stdio;
    this.serializeMessage = serializeMessage;
    const invocation = createCommandInvocation({
      command: this.launch.command,
      args: this.launch.args,
      env: this.launch.env,
    });
    await new Promise<void>((resolve, reject) => {
      let child: StdioChildProcess;
      try {
        child = this.spawnProcess(invocation.command, invocation.args, {
          cwd: this.launch.cwd,
          env: this.launch.env,
          stdio: ["pipe", "pipe", "pipe"],
          // Leader of its own process group, so stopping it reaches every
          // descendant. Windows uses taskkill /T on the tree instead.
          detached: process.platform !== "win32",
          shell: false,
          windowsHide: true,
          ...(invocation.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        });
      } catch (error) {
        reject(error);
        return;
      }
      this.child = child;
      let spawned = false;
      child.on("error", (error: Error) => {
        if (!spawned) {
          this.child = undefined;
          reject(error);
          return;
        }
        this.onerror?.(error);
      });
      (child as unknown as NodeJS.EventEmitter).once("spawn", () => {
        spawned = true;
        this.hooks.onSpawn?.();
        resolve();
      });
      child.on("close", () => {
        this.exit = { code: child.exitCode, signal: child.signalCode };
        if (spawned) this.hooks.onExit?.();
        if (this.child === child) this.child = undefined;
        // The leader is gone; anything it started may not be. Reap the group
        // before anyone treats this server as stopped.
        this.reaping = terminateOwnedProcessTree(child, {
          gracefulTimeoutMs: TERMINATE_GRACE_MS,
          forceTimeoutMs: FORCE_TERMINATE_MS,
        }).catch(() => undefined);
        this.onclose?.();
      });
      // Nothing thrown here may escape: a throw from a stream listener is an
      // uncaught exception in the main process.
      child.stdout?.on("data", (chunk: Buffer) => {
        let frames: McpStdioFrame[];
        try {
          frames = this.frames.push(chunk);
        } catch (error) {
          this.reportError(error);
          return;
        }
        for (const frame of frames) {
          try {
            if (frame.kind === "oversized") {
              this.settleOversized(frame);
              continue;
            }
            const message = deserializeMessage(frame.text);
            this.noteAnswered(message);
            this.onmessage?.(message);
          } catch (error) {
            this.reportError(error);
          }
        }
      });
      child.stderr?.setEncoding?.("utf8");
      child.stderr?.on("data", (chunk: string | Buffer) => {
        const combined = this.outputTail + String(chunk);
        this.outputTail = combined.length > OUTPUT_TAIL_BYTES
          ? combined.slice(combined.length - OUTPUT_TAIL_BYTES)
          : combined;
      });
      child.stdin?.on("error", (error: Error) => this.onerror?.(error));
      child.stdout?.on("error", (error: Error) => this.onerror?.(error));
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stdin = this.child?.stdin;
    const serializeMessage = this.serializeMessage;
    if (!stdin || !serializeMessage || this.closed) throw new Error("The MCP server is not running.");
    this.noteSent(message);
    try {
      await this.write(stdin, serializeMessage, message);
    } catch (error) {
      // The server never received this request, so it cannot answer it.
      if ("method" in message && "id" in message) this.outstanding.delete(requestKey(message.id));
      throw error;
    }
  }

  private async write(
    stdin: Writable,
    serializeMessage: (message: JSONRPCMessage) => string,
    message: JSONRPCMessage,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const ok = stdin.write(serializeMessage(message), (error) => {
        if (error) reject(error);
      });
      if (ok) {
        resolve();
        return;
      }
      // A server that exits with this write still buffered never drains, so
      // the close has to settle the wait too.
      const settle = (error?: Error): void => {
        stdin.removeListener("drain", onDrain);
        stdin.removeListener("close", onClose);
        stdin.removeListener("error", settle);
        if (error) reject(error);
        else resolve();
      };
      const onDrain = (): void => settle();
      const onClose = (): void => settle(new Error("The MCP server stopped reading its input."));
      stdin.once("drain", onDrain);
      stdin.once("close", onClose);
      stdin.once("error", settle);
    });
  }

  /**
   * Stop the server: close stdin and give it a moment to exit on its own, as
   * the MCP stdio transport describes, then terminate the whole group.
   */
  async close(): Promise<void> {
    this.closed = true;
    if (this.closing) return await this.closing;
    const child = this.child;
    this.closing = (async () => {
      // Already exited and being reaped: signalling its process group again
      // later could reach an unrelated group that reused the id.
      if (!child) {
        await this.reaping;
        return;
      }
      try {
        child.stdin?.end();
      } catch {
        // Already closed.
      }
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, STDIN_CLOSE_GRACE_MS);
          timer.unref?.();
          child.once("close", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      await terminateOwnedProcessTree(child, {
        gracefulTimeoutMs: TERMINATE_GRACE_MS,
        forceTimeoutMs: FORCE_TERMINATE_MS,
      });
    })();
    try {
      await this.closing;
    } finally {
      this.frames.clear();
      this.outstanding.clear();
    }
  }

  private noteSent(message: JSONRPCMessage): void {
    if (!("method" in message)) return;
    if ("id" in message) {
      this.outstanding.set(requestKey(message.id), message.id);
      return;
    }
    // A request the client gave up on is no longer waiting for an answer.
    const requestId = message.method === "notifications/cancelled" ? message.params?.requestId : undefined;
    if (typeof requestId === "string" || typeof requestId === "number") {
      this.outstanding.delete(requestKey(requestId));
    }
  }

  private noteAnswered(message: JSONRPCMessage): void {
    if (!("method" in message) && "id" in message && message.id !== undefined) {
      this.outstanding.delete(requestKey(message.id));
    }
  }

  /**
   * Fail what an oversized message answered, and only that. A response whose
   * id shows gets an error in its place, or is dropped when nothing waits for
   * it any more, such as a request that timed out. One whose id cannot be read
   * leaves every waiting request unanswerable, so each fails with the same
   * reason and the connection closes; the next use starts it again. A request
   * or notification from the server is dropped and reported.
   */
  private settleOversized(frame: Extract<McpStdioFrame, { kind: "oversized" }>): void {
    const error = new McpStdioMessageTooLargeError(frame.bytes, this.frames.maxMessageBytes);
    const { id, hasMethod } = scanOversizedMessageEnvelope(frame.head, frame.tail);
    if (!hasMethod && id !== undefined && this.outstanding.has(requestKey(id))) {
      this.failRequest(id, error);
      return;
    }
    this.reportError(error);
    // Dropped: the server's own message, a late answer, or nothing waiting.
    if (hasMethod || id !== undefined || this.outstanding.size === 0) return;
    for (const id of [...this.outstanding.values()]) this.failRequest(id, error);
    void this.close().catch(() => undefined);
  }

  private failRequest(id: string | number, error: McpStdioMessageTooLargeError): void {
    this.outstanding.delete(requestKey(id));
    this.onmessage?.({
      jsonrpc: "2.0",
      id,
      error: {
        code: loadedMcpTypes().ErrorCode.InternalError,
        message: error.message,
        data: { reason: error.reason, messageBytes: error.messageBytes, limitBytes: error.limitBytes },
      },
    });
  }

  private reportError(error: unknown): void {
    try {
      this.onerror?.(error instanceof Error ? error : new Error(String(error)));
    } catch {
      // A failing error handler must not take the main process with it.
    }
  }
}

function requestKey(id: string | number): string {
  return `${typeof id}:${id}`;
}

/** Whether a running server replied with an error. The SDK reports a closed
 * pipe the same way, under a code servers also use for their own errors. */
function answeredWithError(error: unknown): boolean {
  return isMcpError(error)
    && !(error.code === loadedMcpTypes().ErrorCode.ConnectionClosed && error.message.endsWith("Connection closed"));
}

/** Describe why a server stopped before or during the MCP handshake. */
export function describeStdioStartFailure(params: {
  error: unknown;
  transport?: OwnedStdioClientTransport;
  displayName: string;
  command: string;
  timedOut: boolean;
  /** The connection's MCP Events switch. Omit where the operator has none. */
  mcpEvents?: boolean;
  /** The server advertised Events after fallback, then refused initialize. */
  lateEvents?: "thread" | "test";
  /** The handshake succeeded, so a later request is what failed. */
  connected?: boolean;
}): McpStdioLaunchError {
  if (params.error instanceof McpStdioLaunchError) return params.error;
  const code = (params.error as NodeJS.ErrnoException | undefined)?.code;
  const output = params.transport?.output() || undefined;
  if (code === "ENOENT") {
    return new McpStdioLaunchError(
      "not_found",
      `${params.command} is no longer there. Edit ${params.displayName} and choose the program again.`,
    );
  }
  if (code === "EACCES" || code === "EPERM") {
    return new McpStdioLaunchError("not_executable", `${params.command} is not executable by your account.`);
  }
  if (code === "ENOTDIR" || code === "ENOEXEC") {
    return new McpStdioLaunchError("spawn_failed", `${params.command} could not be started (${code}).`);
  }
  // The SDK may already have closed stdin and observed exit code 0 by the
  // time the rejected initialize reaches us. The reply is stronger evidence.
  if (params.lateEvents && !params.connected && !params.timedOut && answeredWithError(params.error)) {
    const retry = params.lateEvents === "thread"
      ? "Ask the user to choose Reconnect in the thread’s PwrAgent MCPs panel, then search again."
      : "Test again to allow more startup time.";
    return new McpStdioLaunchError(
      "no_handshake",
      `${params.displayName} offered MCP Events too late and rejected the earlier MCP version. ${retry}`,
      output,
    );
  }
  const exit = params.transport?.exitStatus;
  if (exit) {
    const how = exit.signal ? `signal ${exit.signal}` : `exit code ${exit.code ?? "unknown"}`;
    return new McpStdioLaunchError(
      "exited",
      `${params.displayName} exited before it answered (${how}).`,
      output,
    );
  }
  if (params.timedOut) {
    return new McpStdioLaunchError(
      "no_handshake",
      `${params.displayName} started but did not answer as an MCP server. Check that it speaks MCP over stdio; some servers need a flag such as --stdio.`,
      output,
    );
  }
  if (answeredWithError(params.error)) {
    // Fixed sentences: the server's own error text never reaches an agent.
    const advice = params.mcpEvents === undefined ? ""
      : params.mcpEvents
        ? " If it was still installing or starting, test again. It may also need an MCP version PwrAgent does not support."
        : " If it needs MCP 2026-07-28, turn on MCP Events for this connection in Settings.";
    return new McpStdioLaunchError(
      "no_handshake",
      params.connected
        ? `${params.displayName} connected, but its tools could not be read.`
        : `${params.displayName} started but did not accept the MCP handshake.${advice}`,
      output,
    );
  }
  return new McpStdioLaunchError(
    "spawn_failed",
    `${params.displayName} could not be started.`,
    output,
  );
}

/** The stored launch with its folder defaulted and secrets substituted. */
export function resolveStdioLaunch(params: {
  launch: McpStdioLaunch;
  secretValues: Record<string, string>;
  processEnv: NodeJS.ProcessEnv;
  loginShellPath?: string;
  proxyEnvironment?: Record<string, string>;
  platform?: NodeJS.Platform;
}): ResolvedStdioLaunch {
  const variables = Object.create(null) as Record<string, string>;
  const secrets: string[] = [];
  for (const entry of params.launch.env) {
    if (entry.secret) {
      const value = Object.hasOwn(params.secretValues, entry.name)
        ? params.secretValues[entry.name]
        : undefined;
      if (value === undefined) {
        throw new McpStdioLaunchError(
          "secret_unavailable",
          `PwrAgent could not read the stored value of ${entry.name}. Edit this connection and enter it again.`,
        );
      }
      variables[entry.name] = value;
      secrets.push(value);
    } else {
      variables[entry.name] = entry.value ?? "";
    }
  }
  return {
    command: params.launch.command,
    args: [...params.launch.args],
    cwd: params.launch.cwd ?? homedir(),
    env: buildStdioServerEnvironment({
      processEnv: params.processEnv,
      ...(params.loginShellPath ? { loginShellPath: params.loginShellPath } : {}),
      command: params.launch.command,
      variables,
      ...(params.proxyEnvironment ? { proxyEnvironment: params.proxyEnvironment } : {}),
      ...(params.platform ? { platform: params.platform } : {}),
    }),
    secrets,
  };
}
