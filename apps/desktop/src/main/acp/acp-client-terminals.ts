import { spawn, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import type { ThreadExecutionMode } from "@pwragent/shared/contracts/normalized-app-server";
import {
  isOwnedProcessTreeAlive,
  terminateOwnedProcessTree,
  type OwnedChildProcess,
} from "../process-tree.js";
import { resolveCanonicalWorkspacePath } from "./acp-client-request-handler.js";
import { threadProcessEnv } from "../child-process-env.js";
import { resolveHostSpawnEnv } from "../host-spawn-env.js";

export const MAX_LIVE_ACP_CLIENT_TERMINALS = 16;
export const MAX_UNRELEASED_ACP_CLIENT_TERMINALS = 64;
export const MAX_RETAINED_ACP_CLIENT_TERMINALS = 32;
export const DEFAULT_ACP_TERMINAL_OUTPUT_BYTE_LIMIT = 4 * 1024 * 1024;
export const MAX_ACP_TERMINAL_OUTPUT_BYTE_LIMIT = 8 * 1024 * 1024;
export const MAX_GLOBAL_RETAINED_ACP_TERMINAL_BYTES = 16 * 1024 * 1024;
const OUTPUT_DRAIN_GRACE_MS = 1_000;
const OUTPUT_CHANGE_THROTTLE_MS = 120;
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

export type AcpRetainedTerminalSnapshot = AcpTerminalOutputSnapshot & {
  terminalId: string;
  command: string;
  args: string[];
  displayCommand: string;
  cwd: string;
  released: boolean;
};

export type AcpClientTerminalChangeEvent = {
  sessionId: string;
  terminalId: string;
  kind: "output" | "exit" | "release" | "evict";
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
  private headIndex = 0;
  private totalBytes = 0;
  private _truncated = false;

  constructor(private readonly byteLimit: number) {}

  get byteLength(): number {
    return this.totalBytes;
  }

  get truncated(): boolean {
    return this._truncated;
  }

  reset(initial?: Buffer | string): void {
    this.chunks = [];
    this.headIndex = 0;
    this.totalBytes = 0;
    this._truncated = false;
    if (initial !== undefined) {
      this.append(initial);
    }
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
      this.headIndex = 0;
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
    while (toDrop > 0 && this.headIndex < this.chunks.length) {
      const head = this.chunks[this.headIndex]!;
      if (head.length <= toDrop) {
        toDrop -= head.length;
        this.headIndex += 1;
      } else {
        this.chunks[this.headIndex] = head.subarray(toDrop);
        toDrop = 0;
      }
    }
    if (this.headIndex >= this.chunks.length) {
      this.chunks = [];
      this.headIndex = 0;
    } else if (this.headIndex >= 64 && this.headIndex * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIndex);
      this.headIndex = 0;
    }
    this.totalBytes -= dropped;
    this._truncated = true;
    return dropped;
  }

  readText(options: { dropIncompleteTrailingSequence?: boolean } = {}): {
    output: string;
    truncated: boolean;
  } {
    if (this.totalBytes === 0) {
      return { output: "", truncated: this._truncated };
    }
    const activeCount = this.chunks.length - this.headIndex;
    const combined = activeCount === 1
      ? this.chunks[this.headIndex]!
      : Buffer.concat(
          this.headIndex === 0 ? this.chunks : this.chunks.slice(this.headIndex),
          this.totalBytes,
        );
    let startOffset = 0;
    if (this._truncated) {
      // Skip leading UTF-8 continuation bytes (0x80..0xBF) left after byte-level trim.
      while (
        startOffset < combined.length
        && (combined[startOffset]! & 0b1100_0000) === 0b1000_0000
      ) {
        startOffset += 1;
      }
    }
    let endOffset = combined.length;
    if (options.dropIncompleteTrailingSequence && endOffset > startOffset) {
      endOffset = trimIncompleteUtf8Tail(combined, startOffset, endOffset);
    }
    return {
      output: combined.subarray(startOffset, endOffset).toString("utf8"),
      truncated: this._truncated,
    };
  }

  /**
   * Read at most the trailing `maxBytes` bytes without concatenating or
   * decoding earlier chunks in the rolling buffer.
   */
  readTailText(
    maxBytes: number,
    options: { dropIncompleteTrailingSequence?: boolean } = {},
  ): {
    output: string;
    truncated: boolean;
  } {
    const budget = Math.max(0, Math.floor(maxBytes));
    if (this.totalBytes === 0 || budget === 0) {
      return { output: "", truncated: this._truncated || this.totalBytes > 0 };
    }
    if (this.totalBytes <= budget) {
      return this.readText(options);
    }
    const tailChunks: Buffer[] = [];
    let remaining = budget;
    for (let index = this.chunks.length - 1; index >= this.headIndex && remaining > 0; index -= 1) {
      const chunk = this.chunks[index]!;
      if (chunk.length <= remaining) {
        tailChunks.push(chunk);
        remaining -= chunk.length;
      } else {
        tailChunks.push(chunk.subarray(chunk.length - remaining));
        remaining = 0;
      }
    }
    tailChunks.reverse();
    const combined = tailChunks.length === 1
      ? tailChunks[0]!
      : Buffer.concat(tailChunks, budget - remaining);
    let startOffset = 0;
    while (
      startOffset < combined.length
      && (combined[startOffset]! & 0b1100_0000) === 0b1000_0000
    ) {
      startOffset += 1;
    }
    let endOffset = combined.length;
    if (options.dropIncompleteTrailingSequence && endOffset > startOffset) {
      endOffset = trimIncompleteUtf8Tail(combined, startOffset, endOffset);
    }
    return {
      output: combined.subarray(startOffset, endOffset).toString("utf8"),
      truncated: true,
    };
  }
}

function trimIncompleteUtf8Tail(buffer: Buffer, startOffset: number, endOffset: number): number {
  // Inspect up to the last 3 bytes to see if an incomplete multi-byte lead sits at the tail.
  let idx = endOffset - 1;
  let continuations = 0;
  while (idx >= startOffset && continuations < 3 && (buffer[idx]! & 0b1100_0000) === 0b1000_0000) {
    continuations += 1;
    idx -= 1;
  }
  if (idx < startOffset) {
    return startOffset;
  }
  const lead = buffer[idx]!;
  let expectedLen = 1;
  if ((lead & 0b1000_0000) === 0) {
    expectedLen = 1;
  } else if ((lead & 0b1110_0000) === 0b1100_0000) {
    expectedLen = 2;
  } else if ((lead & 0b1111_0000) === 0b1110_0000) {
    expectedLen = 3;
  } else if ((lead & 0b1111_1000) === 0b1111_0000) {
    expectedLen = 4;
  }
  const actualLen = endOffset - idx;
  return actualLen < expectedLen ? idx : endOffset;
}

type TerminalRecord = {
  terminalId: string;
  sessionId: string;
  command: string;
  args: string[];
  displayCommand: string;
  cwd: string;
  child: AcpClientTerminalChildProcess;
  buffer: AcpBoundedUtf8Buffer;
  exitStatus: AcpTerminalExitStatus | null;
  exitPromise: Promise<AcpTerminalExitStatus>;
  settleExit: (
    exitCode: number | null,
    signal: string | null,
    options?: { skipDrainGrace?: boolean },
  ) => void;
  outputNotifyTimer?: ReturnType<typeof setTimeout>;
  released: boolean;
  createdAt: number;
};

export type AcpClientTerminalHostOptions = {
  /** With the session, names the thread in each command's environment. */
  backendId?: string;
  spawn?: AcpClientTerminalSpawn;
  maxLiveTerminals?: number;
  maxUnreleasedTerminals?: number;
  maxRetainedTerminals?: number;
  maxGlobalRetainedBytes?: number;
  now?: () => number;
  baseEnv?: NodeJS.ProcessEnv;
  resolveBaseEnv?: () => Promise<NodeJS.ProcessEnv | undefined> | NodeJS.ProcessEnv | undefined;
  onTerminalChange?: (event: AcpClientTerminalChangeEvent) => void;
};

export class AcpClientTerminalHost {
  private readonly terminals = new Map<string, TerminalRecord>();
  private readonly spawnProcess: AcpClientTerminalSpawn;
  private readonly maxLiveTerminals: number;
  private readonly maxUnreleasedTerminals: number;
  private readonly maxRetainedTerminals: number;
  private readonly maxGlobalRetainedBytes: number;
  private readonly now: () => number;
  private readonly backendId?: string;
  private readonly explicitBaseEnv?: NodeJS.ProcessEnv;
  private readonly resolveBaseEnv?: AcpClientTerminalHostOptions["resolveBaseEnv"];
  private onTerminalChange?: (event: AcpClientTerminalChangeEvent) => void;
  private globalRetainedBytes = 0;
  private disposed = false;
  private readonly pendingCreates = new Set<{ sessionId: string; cancelled: boolean }>();

  constructor(options: AcpClientTerminalHostOptions = {}) {
    this.spawnProcess = options.spawn ?? spawn;
    this.backendId = options.backendId;
    this.maxLiveTerminals = options.maxLiveTerminals ?? MAX_LIVE_ACP_CLIENT_TERMINALS;
    this.maxUnreleasedTerminals = options.maxUnreleasedTerminals ?? MAX_UNRELEASED_ACP_CLIENT_TERMINALS;
    this.maxRetainedTerminals = options.maxRetainedTerminals ?? MAX_RETAINED_ACP_CLIENT_TERMINALS;
    this.maxGlobalRetainedBytes = options.maxGlobalRetainedBytes ?? MAX_GLOBAL_RETAINED_ACP_TERMINAL_BYTES;
    this.now = options.now ?? Date.now;
    this.explicitBaseEnv = options.baseEnv;
    this.resolveBaseEnv = options.resolveBaseEnv;
    this.onTerminalChange = options.onTerminalChange;
  }

  setOnTerminalChange(listener: ((event: AcpClientTerminalChangeEvent) => void) | undefined): void {
    this.onTerminalChange = listener;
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
    if (this.disposed) {
      return { outcome: "denied", reason: "terminal-host-disposed" };
    }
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

    const pendingCreate = { sessionId: request.sessionId, cancelled: false };
    this.pendingCreates.add(pendingCreate);
    let baseEnv: NodeJS.ProcessEnv;
    try {
      baseEnv = this.explicitBaseEnv
        ?? (await this.resolveBaseEnv?.())
        ?? await resolveHostSpawnEnv();
    } finally {
      this.pendingCreates.delete(pendingCreate);
    }

    if (this.disposed) {
      return { outcome: "denied", reason: "terminal-host-disposed" };
    }
    if (pendingCreate.cancelled) {
      return { outcome: "denied", reason: "session-disposed" };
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
    const env = {
      ...buildTerminalChildEnv(baseEnv, request.env),
      ...(this.backendId ? threadProcessEnv({ backend: this.backendId, threadId: request.sessionId }) : {}),
    };
    const args = request.args ?? [];
    const child = this.spawnProcess(request.command, args, {
      cwd: resolved.canonicalPath,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    const buffer = new AcpBoundedUtf8Buffer(byteLimit);
    const exitDeferred = Promise.withResolvers<AcpTerminalExitStatus>();
    let settled = false;
    let settleExitFn: (
      exitCode: number | null,
      signal: string | null,
      options?: { skipDrainGrace?: boolean },
    ) => void = () => undefined;
    const displayCommand = args.length > 0 ? `${request.command} ${args.join(" ")}` : request.command;
    const record: TerminalRecord = {
      terminalId,
      sessionId: request.sessionId,
      command: request.command,
      args: [...args],
      displayCommand,
      cwd: resolved.canonicalPath,
      child,
      buffer,
      exitStatus: null,
      exitPromise: exitDeferred.promise,
      settleExit: (exitCode, signal, options) => settleExitFn(exitCode, signal, options),
      released: false,
      createdAt: this.now(),
    };
    this.terminals.set(terminalId, record);

    const onData = (chunk: Buffer | string): void => {
      if (!this.terminals.has(record.terminalId) || record.released) {
        return;
      }
      const delta = record.buffer.append(chunk);
      this.globalRetainedBytes = Math.max(0, this.globalRetainedBytes + delta);
      this.enforceGlobalOutputBudget(record.terminalId);
      this.scheduleOutputChange(record);
    };

    const stdoutDone = trackStreamEnd(child.stdout, onData);
    const stderrDone = trackStreamEnd(child.stderr, onData);

    const settleExit = (
      exitCode: number | null,
      signal: string | null,
      options?: { skipDrainGrace?: boolean },
    ): void => {
      if (settled) return;
      settled = true;
      const finish = (): void => {
        this.clearOutputNotifyTimer(record);
        const status: AcpTerminalExitStatus = { exitCode, signal };
        record.exitStatus = status;
        exitDeferred.resolve(status);
        this.emitTerminalChange({
          sessionId: record.sessionId,
          terminalId: record.terminalId,
          kind: "exit",
        });
      };
      if (options?.skipDrainGrace) {
        finish();
        return;
      }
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
        .then(finish);
    };
    settleExitFn = settleExit;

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

  hasRetainedTerminal(sessionId: string, terminalId: string): boolean {
    return this.terminals.get(terminalId)?.sessionId === sessionId;
  }

  readRetainedTerminal(
    sessionId: string,
    terminalId: string,
    maxOutputBytes?: number,
  ): AcpRetainedTerminalSnapshot | undefined {
    const record = this.terminals.get(terminalId);
    if (!record || record.sessionId !== sessionId) {
      return undefined;
    }
    const { output, truncated } = maxOutputBytes !== undefined
      ? record.buffer.readTailText(maxOutputBytes)
      : record.buffer.readText();
    return {
      terminalId: record.terminalId,
      command: record.command,
      args: [...record.args],
      displayCommand: record.displayCommand,
      cwd: record.cwd,
      released: record.released,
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
    if (record.exitStatus === null && !isOwnedProcessTreeAlive(record.child)) {
      record.settleExit(record.child.exitCode, record.child.signalCode ?? "SIGTERM");
    }
    await record.exitPromise;
  }

  async releaseTerminal(params: { sessionId: string; terminalId: string }): Promise<void> {
    const record = this.terminals.get(params.terminalId);
    if (!record || record.sessionId !== params.sessionId) {
      throw new Error(`Unknown ACP terminal: ${params.terminalId}`);
    }
    if (!record.released) {
      this.clearOutputNotifyTimer(record);
      record.released = true;
      if (record.exitStatus === null) {
        await terminateOwnedProcessTree(record.child, {
          gracefulTimeoutMs: KILL_GRACEFUL_TIMEOUT_MS,
          forceTimeoutMs: KILL_FORCE_TIMEOUT_MS,
        }).catch(() => undefined);
        if (record.exitStatus === null && !isOwnedProcessTreeAlive(record.child)) {
          record.settleExit(record.child.exitCode, record.child.signalCode ?? "SIGTERM", {
            skipDrainGrace: true,
          });
        }
        await record.exitPromise.catch(() => undefined);
      }
      this.emitTerminalChange({
        sessionId: record.sessionId,
        terminalId: record.terminalId,
        kind: "release",
      });
      this.pruneReleasedTerminals();
    }
  }

  async disposeSession(sessionId: string): Promise<void> {
    for (const pending of this.pendingCreates) {
      if (pending.sessionId === sessionId) {
        pending.cancelled = true;
      }
    }
    const matching = [...this.terminals.values()].filter(
      (record) => record.sessionId === sessionId,
    );
    await Promise.all(matching.map(async (record) => {
      this.clearOutputNotifyTimer(record);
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
    this.disposed = true;
    for (const pending of this.pendingCreates) {
      pending.cancelled = true;
    }
    const all = [...this.terminals.values()];
    await Promise.all(all.map(async (record) => {
      this.clearOutputNotifyTimer(record);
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

  private clearOutputNotifyTimer(record: TerminalRecord): void {
    if (record.outputNotifyTimer !== undefined) {
      clearTimeout(record.outputNotifyTimer);
      record.outputNotifyTimer = undefined;
    }
  }

  private scheduleOutputChange(record: TerminalRecord): void {
    if (!this.onTerminalChange || record.outputNotifyTimer !== undefined) {
      return;
    }
    record.outputNotifyTimer = setTimeout(() => {
      record.outputNotifyTimer = undefined;
      if (!this.terminals.has(record.terminalId) || record.released) {
        return;
      }
      this.emitTerminalChange({
        sessionId: record.sessionId,
        terminalId: record.terminalId,
        kind: "output",
      });
    }, OUTPUT_CHANGE_THROTTLE_MS);
    record.outputNotifyTimer.unref?.();
  }

  private emitTerminalChange(event: AcpClientTerminalChangeEvent): void {
    try {
      this.onTerminalChange?.(event);
    } catch {
      // Listener errors must never disrupt terminal lifecycle or exit settlement.
    }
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
        this.emitTerminalChange({
          sessionId: oldest.sessionId,
          terminalId: oldest.terminalId,
          kind: "evict",
        });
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

const BLOCKED_TERMINAL_ENV_OVERRIDE_PATTERN =
  /^(?:PWRAGENT_(?:MCP|IPC)_|DYLD_|LD_PRELOAD$|LD_LIBRARY_PATH$|NODE_OPTIONS$)/i;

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
    if (BLOCKED_TERMINAL_ENV_OVERRIDE_PATTERN.test(key)) continue;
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
