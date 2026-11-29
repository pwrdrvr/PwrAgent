import { spawn, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import {
  terminateOwnedProcessTree,
  type OwnedChildProcess,
} from "../process-tree.js";
import { resolveCanonicalWorkspacePath } from "./acp-client-request-handler.js";

export const MAX_LIVE_ACP_CLIENT_TERMINALS = 16;
export const MAX_UNRELEASED_ACP_CLIENT_TERMINALS = 64;
export const MAX_RETAINED_ACP_CLIENT_TERMINALS = 32;
export const DEFAULT_ACP_TERMINAL_OUTPUT_BYTE_LIMIT = 4 * 1024 * 1024;
export const MAX_ACP_TERMINAL_OUTPUT_BYTE_LIMIT = 8 * 1024 * 1024;
export const MAX_GLOBAL_RETAINED_ACP_TERMINAL_BYTES = 16 * 1024 * 1024;
const OUTPUT_DRAIN_GRACE_MS = 1_000;
const KILL_GRACEFUL_TIMEOUT_MS = 5_000;
const KILL_FORCE_TIMEOUT_MS = 5_000;

export type AcpTerminalExitStatus = {
  exitCode: number | null;
  signal: string | null;
};

export type AcpTerminalOutputSnapshot = {
  output: string;
  truncated: boolean;
  exitStatus: AcpTerminalExitStatus | null;
};

export type AcpClientTerminalChildProcess = OwnedChildProcess & {
  stdout: Readable | null;
  stderr: Readable | null;
  on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
};

export type AcpClientTerminalSpawn = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => AcpClientTerminalChildProcess;

export type AcpClientTerminalCreateResult =
  | { outcome: "allowed"; terminalId: string }
  | { outcome: "permission-required"; reason: string; cwd: string; command: string }
  | { outcome: "denied"; reason: string };

/**
 * UTF-8-safe bounded rolling byte buffer for ACP client terminal output.
 *
 * Keeps at most `byteLimit` trailing bytes. When bytes are trimmed from the
 * head, decoding skips any orphaned UTF-8 continuation bytes (`10xxxxxx`) so
 * the returned string always starts on a valid code-point boundary.
 */
export class AcpBoundedUtf8Buffer {
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  private _truncated = false;

  constructor(private readonly byteLimit: number) {}

  get byteLength(): number {
    return this.totalBytes;
  }

  get truncated(): boolean {
    return this._truncated;
  }

  append(chunk: Buffer | string): number {
    const buffer = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    if (buffer.length === 0) {
      return 0;
    }
    const previousBytes = this.totalBytes;
    if (buffer.length >= this.byteLimit) {
      const droppedBytes = buffer.length > this.byteLimit || previousBytes > 0;
      this.chunks = [buffer.subarray(buffer.length - this.byteLimit)];
      this.totalBytes = this.chunks[0]!.length;
      if (droppedBytes) {
        this._truncated = true;
      }
      return this.totalBytes - previousBytes;
    }
    this.chunks.push(buffer);
    this.totalBytes += buffer.length;
    this.trimTo(this.byteLimit);
    return this.totalBytes - previousBytes;
  }

  trimTo(maxBytes: number): number {
    const target = Math.max(0, maxBytes);
    if (this.totalBytes <= target) {
      return 0;
    }
    let toDrop = this.totalBytes - target;
    const dropped = toDrop;
    while (toDrop > 0 && this.chunks.length > 0) {
      const head = this.chunks[0]!;
      if (head.length <= toDrop) {
        toDrop -= head.length;
        this.chunks.shift();
      } else {
        this.chunks[0] = head.subarray(toDrop);
        toDrop = 0;
      }
    }
    this.totalBytes -= dropped;
    this._truncated = true;
    return dropped;
  }

  readText(): { output: string; truncated: boolean } {
    if (this.totalBytes === 0) {
      return { output: "", truncated: this._truncated };
    }
    const combined = this.chunks.length === 1
      ? this.chunks[0]!
      : Buffer.concat(this.chunks, this.totalBytes);
    let offset = 0;
    if (this._truncated) {
      // Skip leading UTF-8 continuation bytes (0x80..0xBF) left after byte-level trim.
      while (offset < combined.length && (combined[offset]! & 0b1100_0000) === 0b1000_0000) {
        offset += 1;
      }
    }
    return {
      output: combined.subarray(offset).toString("utf8"),
      truncated: this._truncated,
    };
  }
}

type TerminalRecord = {
  terminalId: string;
  sessionId: string;
  command: string;
  cwd: string;
  child: AcpClientTerminalChildProcess;
  buffer: AcpBoundedUtf8Buffer;
  exitStatus: AcpTerminalExitStatus | null;
  exitPromise: Promise<AcpTerminalExitStatus>;
  released: boolean;
  createdAt: number;
};

export type AcpClientTerminalHostOptions = {
  spawn?: AcpClientTerminalSpawn;
  maxLiveTerminals?: number;
  maxUnreleasedTerminals?: number;
  maxRetainedTerminals?: number;
  maxGlobalRetainedBytes?: number;
  now?: () => number;
  baseEnv?: NodeJS.ProcessEnv;
};

export class AcpClientTerminalHost {
  private readonly terminals = new Map<string, TerminalRecord>();
  private readonly spawnProcess: AcpClientTerminalSpawn;
  private readonly maxLiveTerminals: number;
  private readonly maxUnreleasedTerminals: number;
  private readonly maxRetainedTerminals: number;
  private readonly maxGlobalRetainedBytes: number;
  private readonly now: () => number;
  private readonly baseEnv: NodeJS.ProcessEnv;
  private globalRetainedBytes = 0;

  constructor(options: AcpClientTerminalHostOptions = {}) {
    this.spawnProcess = options.spawn ?? spawn;
    this.maxLiveTerminals = options.maxLiveTerminals ?? MAX_LIVE_ACP_CLIENT_TERMINALS;
    this.maxUnreleasedTerminals = options.maxUnreleasedTerminals ?? MAX_UNRELEASED_ACP_CLIENT_TERMINALS;
    this.maxRetainedTerminals = options.maxRetainedTerminals ?? MAX_RETAINED_ACP_CLIENT_TERMINALS;
    this.maxGlobalRetainedBytes = options.maxGlobalRetainedBytes ?? MAX_GLOBAL_RETAINED_ACP_TERMINAL_BYTES;
    this.now = options.now ?? Date.now;
    this.baseEnv = options.baseEnv ?? process.env;
  }

  async createTerminal(request: {
    sessionId: string;
    command: string;
    args?: string[];
    cwd?: string | null;
    env?: Record<string, string> | Array<{ name: string; value: string }>;
    outputByteLimit?: number | null;
    executionMode: ThreadExecutionMode;
    approvalPolicy?: "default" | "deny-all";
    workspaceRoots: string[];
    approved?: boolean;
  }): Promise<AcpClientTerminalCreateResult> {
    if (request.approvalPolicy === "deny-all") {
      return { outcome: "denied", reason: "policy-deny-all" };
    }
    const candidateCwd = request.cwd?.trim() || request.workspaceRoots[0];
    if (!candidateCwd) {
      return { outcome: "denied", reason: "no-workspace-roots" };
    }
    const resolved = resolveCanonicalWorkspacePath(candidateCwd, request.workspaceRoots);
    if (!resolved.allowed) {
      return {
        outcome: "denied",
        reason: resolved.reason === "path-outside-workspace"
          ? "cwd-outside-workspace"
          : resolved.reason,
      };
    }
    if (request.executionMode !== "full-access" && request.approved !== true) {
      return {
        outcome: "permission-required",
        reason: "terminal-requires-approval",
        cwd: resolved.canonicalPath,
        command: request.command,
      };
    }

    let liveCount = 0;
    let unreleasedCount = 0;
    for (const record of this.terminals.values()) {
      if (record.exitStatus === null) liveCount += 1;
      if (!record.released) unreleasedCount += 1;
    }
    if (liveCount >= this.maxLiveTerminals) {
      return { outcome: "denied", reason: "live-terminal-limit-exceeded" };
    }
    if (unreleasedCount >= this.maxUnreleasedTerminals) {
      return { outcome: "denied", reason: "unreleased-terminal-limit-exceeded" };
    }

    const byteLimit = clampOutputByteLimit(request.outputByteLimit);
    const terminalId = `acp-term-${randomUUID()}`;
    const env = buildTerminalChildEnv(this.baseEnv, request.env);
    const args = request.args ?? [];
    const child = this.spawnProcess(request.command, args, {
      cwd: resolved.canonicalPath,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    const buffer = new AcpBoundedUtf8Buffer(byteLimit);
    const exitDeferred = Promise.withResolvers<AcpTerminalExitStatus>();
    const record: TerminalRecord = {
      terminalId,
      sessionId: request.sessionId,
      command: request.command,
      cwd: resolved.canonicalPath,
      child,
      buffer,
      exitStatus: null,
      exitPromise: exitDeferred.promise,
      released: false,
      createdAt: this.now(),
    };
    this.terminals.set(terminalId, record);

    const onData = (chunk: Buffer | string): void => {
      if (!this.terminals.has(record.terminalId)) {
        return;
      }
      const delta = record.buffer.append(chunk);
      this.globalRetainedBytes = Math.max(0, this.globalRetainedBytes + delta);
      this.enforceGlobalOutputBudget(record.terminalId);
    };

    const stdoutDone = trackStreamEnd(child.stdout, onData);
    const stderrDone = trackStreamEnd(child.stderr, onData);

    let settled = false;
    const settleExit = (exitCode: number | null, signal: string | null): void => {
      if (settled) return;
      settled = true;
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      const drainGrace = new Promise<void>((resolve) => {
        drainTimer = setTimeout(resolve, OUTPUT_DRAIN_GRACE_MS);
        drainTimer.unref?.();
      });
      void Promise.race([Promise.all([stdoutDone, stderrDone]), drainGrace])
        .finally(() => {
          if (drainTimer !== undefined) {
            clearTimeout(drainTimer);
            drainTimer = undefined;
          }
        })
        .then(() => {
          const status: AcpTerminalExitStatus = { exitCode, signal };
          record.exitStatus = status;
          exitDeferred.resolve(status);
        });
    };

    child.on("error", (error) => {
      onData(Buffer.from(`${error.message}\n`, "utf8"));
      settleExit(1, null);
    });
    child.on("exit", (code, signal) => {
      settleExit(code, signal);
    });
    child.on("close", () => {
      settleExit(child.exitCode, child.signalCode);
    });

    return { outcome: "allowed", terminalId };
  }

  readOutput(params: { sessionId: string; terminalId: string }): AcpTerminalOutputSnapshot {
    const record = this.requireTerminal(params.sessionId, params.terminalId, { allowReleased: false });
    const { output, truncated } = record.buffer.readText();
    return {
      output,
      truncated,
      exitStatus: record.exitStatus,
    };
  }

  readRetainedSnapshot(sessionId: string, terminalId: string): AcpTerminalOutputSnapshot | undefined {
    const record = this.terminals.get(terminalId);
    if (!record || record.sessionId !== sessionId) {
      return undefined;
    }
    const { output, truncated } = record.buffer.readText();
    return {
      output,
      truncated,
      exitStatus: record.exitStatus,
    };
  }

  async waitForExit(params: {
    sessionId: string;
    terminalId: string;
  }): Promise<AcpTerminalExitStatus> {
    const record = this.requireTerminal(params.sessionId, params.terminalId, { allowReleased: false });
    return await record.exitPromise;
  }

  async killTerminal(params: { sessionId: string; terminalId: string }): Promise<void> {
    const record = this.requireTerminal(params.sessionId, params.terminalId, { allowReleased: false });
    if (record.exitStatus !== null) {
      return;
    }
    await terminateOwnedProcessTree(record.child, {
      gracefulTimeoutMs: KILL_GRACEFUL_TIMEOUT_MS,
      forceTimeoutMs: KILL_FORCE_TIMEOUT_MS,
    });
    await record.exitPromise;
  }

  async releaseTerminal(params: { sessionId: string; terminalId: string }): Promise<void> {
    const record = this.terminals.get(params.terminalId);
    if (!record || record.sessionId !== params.sessionId) {
      throw new Error(`Unknown ACP terminal: ${params.terminalId}`);
    }
    if (!record.released) {
      record.released = true;
      if (record.exitStatus === null) {
        await terminateOwnedProcessTree(record.child, {
          gracefulTimeoutMs: KILL_GRACEFUL_TIMEOUT_MS,
          forceTimeoutMs: KILL_FORCE_TIMEOUT_MS,
        }).catch(() => undefined);
        await record.exitPromise.catch(() => undefined);
      }
      this.pruneReleasedTerminals();
    }
  }

  async disposeSession(sessionId: string): Promise<void> {
    const matching = [...this.terminals.values()].filter(
      (record) => record.sessionId === sessionId,
    );
    await Promise.all(matching.map(async (record) => {
      if (record.exitStatus === null) {
        await terminateOwnedProcessTree(record.child, {
          gracefulTimeoutMs: KILL_GRACEFUL_TIMEOUT_MS,
          forceTimeoutMs: KILL_FORCE_TIMEOUT_MS,
        }).catch(() => undefined);
      }
      if (this.terminals.delete(record.terminalId)) {
        this.globalRetainedBytes = Math.max(0, this.globalRetainedBytes - record.buffer.byteLength);
      }
    }));
  }

  async disposeAll(): Promise<void> {
    const all = [...this.terminals.values()];
    await Promise.all(all.map(async (record) => {
      if (record.exitStatus === null) {
        await terminateOwnedProcessTree(record.child, {
          gracefulTimeoutMs: KILL_GRACEFUL_TIMEOUT_MS,
          forceTimeoutMs: KILL_FORCE_TIMEOUT_MS,
        }).catch(() => undefined);
      }
    }));
    this.terminals.clear();
    this.globalRetainedBytes = 0;
  }

  private requireTerminal(
    sessionId: string,
    terminalId: string,
    options: { allowReleased: boolean },
  ): TerminalRecord {
    const record = this.terminals.get(terminalId);
    if (!record || record.sessionId !== sessionId) {
      throw new Error(`Unknown ACP terminal: ${terminalId}`);
    }
    if (!options.allowReleased && record.released) {
      throw new Error(`ACP terminal already released: ${terminalId}`);
    }
    return record;
  }

  private pruneReleasedTerminals(): void {
    const released = [...this.terminals.values()]
      .filter((record) => record.released)
      .sort((a, b) => a.createdAt - b.createdAt);
    while (released.length > this.maxRetainedTerminals) {
      const oldest = released.shift();
      if (!oldest) break;
      if (this.terminals.delete(oldest.terminalId)) {
        this.globalRetainedBytes = Math.max(0, this.globalRetainedBytes - oldest.buffer.byteLength);
      }
    }
  }

  private enforceGlobalOutputBudget(activeTerminalId: string): void {
    if (this.globalRetainedBytes <= this.maxGlobalRetainedBytes) {
      return;
    }
    const candidates = [...this.terminals.values()].sort((a, b) => {
      // Evict released snapshots before trimming live terminals; trim active last.
      if (a.released !== b.released) return a.released ? -1 : 1;
      if (a.terminalId === activeTerminalId) return 1;
      if (b.terminalId === activeTerminalId) return -1;
      return a.createdAt - b.createdAt;
    });
    for (const candidate of candidates) {
      if (this.globalRetainedBytes <= this.maxGlobalRetainedBytes) {
        break;
      }
      const excess = this.globalRetainedBytes - this.maxGlobalRetainedBytes;
      const target = Math.max(0, candidate.buffer.byteLength - excess);
      const dropped = candidate.buffer.trimTo(target);
      this.globalRetainedBytes = Math.max(0, this.globalRetainedBytes - dropped);
    }
  }
}

function clampOutputByteLimit(limit: number | null | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) {
    return DEFAULT_ACP_TERMINAL_OUTPUT_BYTE_LIMIT;
  }
  return Math.min(Math.floor(limit), MAX_ACP_TERMINAL_OUTPUT_BYTE_LIMIT);
}

function buildTerminalChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  overrides: Record<string, string> | Array<{ name: string; value: string }> | undefined,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (/^PWRAGENT_(?:MCP|IPC)_/i.test(key)) continue;
    env[key] = value;
  }
  if (!overrides) {
    return env;
  }
  const entries = Array.isArray(overrides)
    ? overrides.map((entry) => [entry.name, entry.value] as const)
    : Object.entries(overrides);
  for (const [key, value] of entries) {
    if (!key) continue;
    if (process.platform === "win32") {
      const existingKey = Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase());
      if (existingKey && existingKey !== key) {
        delete env[existingKey];
      }
    }
    env[key] = value;
  }
  return env;
}

function trackStreamEnd(
  stream: Readable | null,
  onData: (chunk: Buffer | string) => void,
): Promise<void> {
  if (!stream) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const finish = (): void => resolve();
    stream.on("data", onData);
    stream.once("end", finish);
    stream.once("close", finish);
    stream.once("error", finish);
  });
}
