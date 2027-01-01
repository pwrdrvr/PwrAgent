import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

/**
 * Controlled executable-backed Codex provider (`0.173.0` streaming & `0.174.0`
 * bounded `thread.window`) for desktop E2E.
 *
 * Configured via production `[models.codex].path` so the shipping owner runs
 * its real `CodexAppServerClient`, `readHistoryTail` (`thread/turns/list` +
 * `thread/items/list` with `deferOutput`), PWF3 `thread.window` / `thread.history`,
 * and native event subscriptions — while the test process drives exact
 * deterministic barriers over a loopback TCP NDJSON control socket.
 */

export const CONTROLLED_CODEX_STREAMING_VERSION = "0.173.0";
export const CONTROLLED_CODEX_WINDOW_VERSION = "0.174.0";
export const CONTROLLED_CODEX_VERSION = CONTROLLED_CODEX_STREAMING_VERSION;

export type ControlledCodexItem =
  | {
      id: string;
      type: "userMessage";
      content: Array<{ type: "text"; text: string }>;
      startedAtMs?: number;
    }
  | {
      id: string;
      type: "agentMessage";
      text: string;
      phase?: "commentary" | "final";
      startedAtMs?: number;
    }
  | {
      id: string;
      type: "commandExecution";
      command: string;
      status: "inProgress" | "completed";
      startedAtMs?: number;
    };

export type ControlledCodexTurn = {
  id: string;
  status: "inProgress" | "completed";
  startedAt: number;
  completedAt: number | null;
  items: ControlledCodexItem[];
};

export type ControlledCodexThreadSeed = {
  id: string;
  title: string;
  cwd?: string;
  turns: ControlledCodexTurn[];
};

type WireMessage =
  | { kind: "request"; id: string | number; method: string; params?: Record<string, unknown> }
  | { kind: "client-notification"; method: string; params?: Record<string, unknown> };

type HeldBarrier = {
  arrived: Promise<void>;
  release: () => void;
};

type RefusalBarrier = {
  refused: Promise<void>;
  clear: () => void;
};

type TurnStartHandle = {
  threadId: string;
  turnId: string;
  prompt: string;
  accept: () => void;
};

type PendingHistoryHold = {
  skipRemaining: number;
  turnId?: string;
  arrived: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
};

type PendingTurnStartWaiter = {
  threadId: string;
  deferred: PromiseWithResolvers<TurnStartHandle>;
};

type MethodWaiter = {
  method: string;
  minCount: number;
  deferred: PromiseWithResolvers<void>;
};

async function writeWindowsSpawnableShim(targetPath: string): Promise<string> {
  if (process.platform !== "win32" || path.extname(targetPath)) {
    return targetPath;
  }
  await writeFile(
    `${targetPath}.cmd`,
    [
      "@echo off",
      `node "%~dp0${path.basename(targetPath)}" %*`,
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n"),
    "utf8",
  );
  return `${targetPath}.cmd`;
}

function buildBridgeScript(port: number, version: string): string {
  return `#!/usr/bin/env node
const net = require("node:net");
const readline = require("node:readline");

const VERSION = ${JSON.stringify(version)};
const CONTROL_PORT = ${port};

if (process.argv.includes("--version")) {
  process.stdout.write("codex-cli " + VERSION + "\\n");
  process.exit(0);
}

if (!process.argv.includes("app-server")) {
  process.stderr.write("controlled-codex: expected app-server mode\\n");
  process.exit(2);
}

const queuedToControl = [];
let connected = false;
const socket = net.createConnection({ host: "127.0.0.1", port: CONTROL_PORT });
socket.setNoDelay(true);

function sendToControl(payload) {
  const line = JSON.stringify(payload) + "\\n";
  if (connected && !socket.destroyed) {
    socket.write(line);
  } else {
    queuedToControl.push(line);
  }
}

socket.on("connect", () => {
  connected = true;
  while (queuedToControl.length > 0 && !socket.destroyed) {
    socket.write(queuedToControl.shift());
  }
});

socket.on("error", () => {
  process.exit(1);
});

socket.on("close", () => {
  process.exit(0);
});

const fromControl = readline.createInterface({ input: socket });
fromControl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.kind === "response") {
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: message.id, result: message.result }) + "\\n",
    );
  } else if (message.kind === "error") {
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", id: message.id, error: message.error }) + "\\n",
    );
  } else if (message.kind === "notification") {
    process.stdout.write(
      JSON.stringify({ jsonrpc: "2.0", method: message.method, params: message.params }) + "\\n",
    );
  }
});

const fromHost = readline.createInterface({ input: process.stdin });
fromHost.on("line", (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    return;
  }
  if (!request || typeof request !== "object") return;
  if (request.id === undefined) {
    sendToControl({
      kind: "client-notification",
      method: request.method ?? "notification",
      params: request.params,
    });
    return;
  }
  sendToControl({
    kind: "request",
    id: request.id,
    method: request.method,
    params: request.params,
  });
});

fromHost.on("close", () => {
  socket.end();
});
`;
}

function extractPromptText(input: unknown): string {
  if (!Array.isArray(input)) return "";
  const parts: string[] = [];
  for (const item of input) {
    if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

function platformFamily(): string {
  return process.platform === "win32" ? "windows" : "unix";
}

function platformOs(): string {
  if (process.platform === "darwin") return "macos";
  if (process.platform === "win32") return "windows";
  return "linux";
}

export class ControlledCodexProvider {
  readonly executablePath: string;
  readonly version: string;
  private readonly rootDir: string;
  private readonly server: net.Server;
  private readonly sockets = new Set<net.Socket>();
  private readonly threads = new Map<string, ControlledCodexThreadSeed>();
  private readonly counts = new Map<string, number>();
  private readonly historyLog: Array<{ seq: number; method: string; detail?: string }> = [];
  private readonly methodWaiters: MethodWaiter[] = [];
  private readonly turnStartWaiters: PendingTurnStartWaiter[] = [];
  private readonly bufferedTurnStarts: TurnStartHandle[] = [];
  private activeSocket: net.Socket | undefined;
  private turnCounter = 0;
  private transientRefusalsRemaining = 0;
  private transientRefusalMessage = "temporary provider history refusal";
  private refusalDeferred: PromiseWithResolvers<void> | undefined;
  private historyHold: PendingHistoryHold | undefined;
  private deferredOutputItemsCount = 0;
  private fullHistoryThreadReadCount = 0;

  private constructor(params: {
    version: string;
    rootDir: string;
    executablePath: string;
    server: net.Server;
    threads: ControlledCodexThreadSeed[];
  }) {
    this.version = params.version;
    this.rootDir = params.rootDir;
    this.executablePath = params.executablePath;
    this.server = params.server;
    for (const thread of params.threads) {
      this.threads.set(thread.id, structuredClone(thread));
    }
  }

  static async create(params: {
    version?: string;
    threads: ControlledCodexThreadSeed[];
  }): Promise<ControlledCodexProvider> {
    const version = params.version ?? CONTROLLED_CODEX_STREAMING_VERSION;
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pwragent-controlled-codex-"));
    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Controlled Codex server failed to bind a TCP port.");
    }
    const rawTarget = path.join(rootDir, "bin", "codex");
    await mkdir(path.dirname(rawTarget), { recursive: true });
    await writeFile(rawTarget, buildBridgeScript(address.port, version), "utf8");
    await chmod(rawTarget, 0o755);
    const executablePath = await writeWindowsSpawnableShim(rawTarget);

    const provider = new ControlledCodexProvider({
      version,
      rootDir,
      executablePath,
      server,
      threads: params.threads,
    });
    server.on("connection", (socket) => provider.attachSocket(socket));
    return provider;
  }

  methodCount(method: string): number {
    return this.counts.get(method) ?? 0;
  }

  deferOutputCount(): number {
    return this.deferredOutputItemsCount;
  }

  fullThreadReadCount(): number {
    return this.fullHistoryThreadReadCount;
  }

  requestLog(): ReadonlyArray<{ seq: number; method: string; detail?: string }> {
    return [...this.historyLog];
  }

  waitForMethod(method: string, minCount = 1): Promise<void> {
    if (this.methodCount(method) >= minCount) {
      return Promise.resolve();
    }
    const deferred = Promise.withResolvers<void>();
    this.methodWaiters.push({ method, minCount, deferred });
    return deferred.promise;
  }

  /**
   * Refuse the next `count` `thread/turns/list` calls with Codex's real
   * unmaterialized-thread error, which `CodexAppServerClient.readHistoryTail`
   * maps to `{ kind: "unavailable", reason: "offline" }` and `readOwnerWindow`
   * maps to PWF3 `ERR_BACKEND_UNAVAILABLE` (retryable).
   */
  armTransientRefusal(count: number, options?: { errorMessage?: string }): RefusalBarrier {
    this.transientRefusalsRemaining = count;
    this.transientRefusalMessage = options?.errorMessage
      ?? (this.version === CONTROLLED_CODEX_WINDOW_VERSION
        ? "thread/turns/list unavailable before first user message"
        : "temporary provider history refusal");
    const deferred = Promise.withResolvers<void>();
    this.refusalDeferred = deferred;
    return {
      refused: deferred.promise,
      clear: () => {
        this.transientRefusalsRemaining = 0;
      },
    };
  }

  /**
   * Hold the next matching `thread/items/list` request (after skipping `skip`
   * matching calls) at a deterministic barrier. The turn's items are snapshotted
   * when the request arrives, so releasing after live deltas mutate stored state
   * delivers the genuine stale pre-delta snapshot.
   */
  holdNextItemsList(options?: { skip?: number; turnId?: string }): HeldBarrier {
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    this.historyHold = {
      skipRemaining: options?.skip ?? 0,
      turnId: options?.turnId,
      arrived,
      release,
    };
    return {
      arrived: arrived.promise,
      release: () => release.resolve(),
    };
  }

  waitForTurnStart(threadId: string): Promise<TurnStartHandle> {
    const index = this.bufferedTurnStarts.findIndex((entry) => entry.threadId === threadId);
    if (index >= 0) {
      return Promise.resolve(this.bufferedTurnStarts.splice(index, 1)[0]!);
    }
    const deferred = Promise.withResolvers<TurnStartHandle>();
    this.turnStartWaiters.push({ threadId, deferred });
    return deferred.promise;
  }

  emitNotification(method: string, params: Record<string, unknown>): void {
    const socket = this.activeSocket;
    if (!socket || socket.destroyed) {
      throw new Error(`ControlledCodexProvider has no connected app-server socket for ${method}`);
    }
    socket.write(JSON.stringify({ kind: "notification", method, params }) + "\n");
  }

  emitTurnStarted(threadId: string, turnId: string): void {
    this.emitNotification("turn/started", {
      threadId,
      turnId,
      turn: {
        id: turnId,
        status: "inProgress",
        startedAt: Math.floor(Date.now() / 1000),
        completedAt: null,
        durationMs: null,
        items: [],
      },
    });
  }

  emitAgentDelta(
    threadId: string,
    turnId: string,
    itemId: string,
    delta: string,
    options?: { updateStoredTurn?: boolean },
  ): void {
    if (options?.updateStoredTurn !== false) {
      this.appendStoredAssistantText(threadId, turnId, itemId, delta);
    }
    this.emitNotification("item/agentMessage/delta", {
      threadId,
      turnId,
      itemId,
      delta,
    });
  }

  recordStoredAssistantText(
    threadId: string,
    turnId: string,
    itemId: string,
    text: string,
    phase: "commentary" | "final" = "final",
  ): void {
    this.appendStoredAssistantText(threadId, turnId, itemId, text, phase);
  }

  emitCompletedAgentMessage(
    threadId: string,
    turnId: string,
    itemId: string,
    text: string,
    phase: "commentary" | "final" = "commentary",
  ): void {
    const turn = this.findTurn(threadId, turnId);
    if (turn) {
      const existing = turn.items.find(
        (item): item is Extract<ControlledCodexItem, { type: "agentMessage" }> =>
          item.type === "agentMessage" && item.id === itemId,
      );
      if (existing) {
        existing.text = text;
        existing.phase = phase;
      } else {
        turn.items.push({
          id: itemId,
          type: "agentMessage",
          text,
          phase,
          startedAtMs: Date.now(),
        });
      }
    }
    this.emitNotification("item/completed", {
      threadId,
      turnId,
      item: {
        id: itemId,
        type: "agentMessage",
        text,
        phase,
      },
    });
  }

  emitCompletedCommandTool(threadId: string, turnId: string, itemId: string, command: string): void {
    const turn = this.findTurn(threadId, turnId);
    if (turn) {
      turn.items.push({
        id: itemId,
        type: "commandExecution",
        command,
        status: "completed",
        startedAtMs: Date.now(),
      });
    }
    this.emitNotification("item/completed", {
      threadId,
      turnId,
      item: {
        id: itemId,
        type: "commandExecution",
        command,
        status: "completed",
      },
    });
  }

  completeTurn(threadId: string, turnId: string, itemId: string, finalText: string): void {
    const turn = this.findTurn(threadId, turnId);
    if (turn) {
      turn.status = "completed";
      turn.completedAt = Math.floor(Date.now() / 1000);
      const existing = turn.items.find(
        (item): item is Extract<ControlledCodexItem, { type: "agentMessage" }> =>
          item.type === "agentMessage" && item.id === itemId,
      );
      if (existing) {
        existing.text = finalText;
      } else {
        turn.items.push({
          id: itemId,
          type: "agentMessage",
          text: finalText,
          phase: "final",
          startedAtMs: Date.now(),
        });
      }
    }
    this.emitNotification("item/completed", {
      threadId,
      turnId,
      item: {
        id: itemId,
        type: "agentMessage",
        text: finalText,
        phase: "final",
      },
    });
    this.emitNotification("turn/completed", {
      threadId,
      turnId,
      turn: {
        id: turnId,
        status: "completed",
        output: [{ type: "text", text: finalText }],
      },
    });
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.destroy();
    }
    this.sockets.clear();
    this.activeSocket = undefined;
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    await rm(this.rootDir, { recursive: true, force: true });
  }

  private findTurn(threadId: string, turnId: string): ControlledCodexTurn | undefined {
    return this.threads.get(threadId)?.turns.find((turn) => turn.id === turnId);
  }

  private appendStoredAssistantText(
    threadId: string,
    turnId: string,
    itemId: string,
    delta: string,
    phase: "commentary" | "final" = "final",
  ): void {
    const turn = this.findTurn(threadId, turnId);
    if (!turn) return;
    const existing = turn.items.find(
      (item): item is Extract<ControlledCodexItem, { type: "agentMessage" }> =>
        item.type === "agentMessage" && item.id === itemId,
    );
    if (existing) {
      existing.text += delta;
    } else {
      turn.items.push({
        id: itemId,
        type: "agentMessage",
        text: delta,
        phase,
        startedAtMs: Date.now(),
      });
    }
  }

  private attachSocket(socket: net.Socket): void {
    socket.setNoDelay(true);
    this.sockets.add(socket);
    this.activeSocket = socket;
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = buffer.slice(0, newlineIndex).trim();
        buffer = buffer.slice(newlineIndex + 1);
        if (line) {
          this.handleWireLine(socket, line);
        }
        newlineIndex = buffer.indexOf("\n");
      }
    });
    socket.on("error", () => undefined);
    socket.on("close", () => {
      this.sockets.delete(socket);
      if (this.activeSocket === socket) {
        this.activeSocket = [...this.sockets].at(-1);
      }
    });
  }

  private handleWireLine(socket: net.Socket, line: string): void {
    let message: WireMessage;
    try {
      message = JSON.parse(line) as WireMessage;
    } catch {
      return;
    }
    if (message.kind !== "request") return;
    const nextCount = (this.counts.get(message.method) ?? 0) + 1;
    this.counts.set(message.method, nextCount);
    const params = message.params ?? {};
    const detail = [
      typeof params.threadId === "string" ? `thread=${params.threadId}` : undefined,
      typeof params.turnId === "string" ? `turn=${params.turnId}` : undefined,
      params.cursor !== undefined ? `cursor=${JSON.stringify(params.cursor)}` : undefined,
    ].filter(Boolean).join(" ") || undefined;
    this.historyLog.push({ seq: this.historyLog.length + 1, method: message.method, detail });
    for (let i = this.methodWaiters.length - 1; i >= 0; i--) {
      const waiter = this.methodWaiters[i]!;
      if (waiter.method === message.method && nextCount >= waiter.minCount) {
        this.methodWaiters.splice(i, 1);
        waiter.deferred.resolve();
      }
    }
    void this.dispatchRequest(socket, message.id, message.method, message.params ?? {});
  }

  private sendResponse(socket: net.Socket, id: string | number, result: unknown): void {
    if (!socket.destroyed) {
      socket.write(JSON.stringify({ kind: "response", id, result }) + "\n");
    }
  }

  private sendError(socket: net.Socket, id: string | number, code: number, message: string): void {
    if (!socket.destroyed) {
      socket.write(JSON.stringify({ kind: "error", id, error: { code, message } }) + "\n");
    }
  }

  private formatThread(thread: ControlledCodexThreadSeed, includeTurns: boolean) {
    const latestTurn = thread.turns.at(-1);
    const active = latestTurn?.status === "inProgress";
    const firstUser = thread.turns[0]?.items.find((item) => item.type === "userMessage");
    const preview = firstUser?.type === "userMessage" ? firstUser.content[0]?.text ?? "" : "";
    const now = Math.floor(Date.now() / 1000);
    return {
      id: thread.id,
      sessionId: thread.id,
      name: thread.title,
      forkedFromId: null,
      parentThreadId: null,
      preview,
      ephemeral: false,
      historyMode: "default",
      modelProvider: "openai",
      createdAt: thread.turns[0]?.startedAt ?? now,
      updatedAt: latestTurn?.completedAt ?? latestTurn?.startedAt ?? now,
      recencyAt: latestTurn?.completedAt ?? latestTurn?.startedAt ?? now,
      status: active ? { type: "active", activeFlags: [] } : { type: "idle" },
      path: null,
      cwd: thread.cwd ?? this.rootDir,
      cliVersion: this.version,
      source: { type: "cli" },
      gitInfo: null,
      extra: null,
      turns: includeTurns
        ? thread.turns.map((turn) => ({
            id: turn.id,
            itemsView: "complete",
            status: turn.status,
            error: null,
            startedAt: turn.startedAt,
            completedAt: turn.completedAt,
            durationMs: turn.completedAt !== null ? Math.max(0, (turn.completedAt - turn.startedAt) * 1000) : null,
            items: turn.items.map(({ startedAtMs: _startedAtMs, ...wireItem }) => wireItem),
          }))
        : [],
    };
  }

  private async dispatchRequest(
    socket: net.Socket,
    id: string | number,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    switch (method) {
      case "initialize": {
        const codexHome = path.join(this.rootDir, "codex-home");
        this.sendResponse(socket, id, {
          userAgent: `codex_app_server_controlled/${this.version}`,
          codexHome,
          platformFamily: platformFamily(),
          platformOs: platformOs(),
        });
        return;
      }
      case "model/list": {
        this.sendResponse(socket, id, {
          data: [
            {
              id: "gpt-5.5",
              model: "gpt-5.5",
              displayName: "GPT-5.5",
              hidden: false,
              supportedReasoningEfforts: [{ reasoningEffort: "medium", description: "Medium" }],
              defaultReasoningEffort: "medium",
              inputModalities: ["text"],
              additionalSpeedTiers: [],
              serviceTiers: [],
              isDefault: true,
            },
          ],
          nextCursor: null,
        });
        return;
      }
      case "account/read": {
        this.sendResponse(socket, id, {
          account: { type: "apiKey", email: "controlled-codex@example.invalid", planType: "plus" },
          requiresOpenaiAuth: false,
        });
        return;
      }
      case "account/rateLimits/read": {
        this.sendResponse(socket, id, { rateLimits: [] });
        return;
      }
      case "config/read": {
        this.sendResponse(socket, id, { config: {}, origins: {}, layers: null });
        return;
      }
      case "skills/list": {
        this.sendResponse(socket, id, { data: [] });
        return;
      }
      case "thread/list": {
        const idsFilter = Array.isArray(params.threadIds)
          ? new Set(params.threadIds.filter((entry): entry is string => typeof entry === "string"))
          : undefined;
        const rows = [...this.threads.values()]
          .filter((thread) => !idsFilter || idsFilter.has(thread.id))
          .map((thread) => this.formatThread(thread, false));
        this.sendResponse(socket, id, { data: rows, nextCursor: null, backwardsCursor: null });
        return;
      }
      case "thread/read": {
        const threadId = typeof params.threadId === "string" ? params.threadId : "";
        const thread = this.threads.get(threadId);
        if (!thread) {
          this.sendError(socket, id, -32004, `Thread ${threadId} not found`);
          return;
        }
        const includeTurns = params.includeTurns !== false && params.excludeTurns !== true;
        if (includeTurns) {
          this.fullHistoryThreadReadCount += 1;
        }
        this.sendResponse(socket, id, {
          thread: this.formatThread(thread, includeTurns),
        });
        return;
      }
      case "thread/turns/list": {
        if (this.transientRefusalsRemaining > 0) {
          this.transientRefusalsRemaining -= 1;
          this.refusalDeferred?.resolve();
          this.sendError(socket, id, -32000, this.transientRefusalMessage);
          return;
        }
        const threadId = typeof params.threadId === "string" ? params.threadId : "";
        const thread = this.threads.get(threadId);
        if (!thread) {
          this.sendError(socket, id, -32004, `Thread ${threadId} not found`);
          return;
        }
        const desc = params.sortDirection === "desc";
        const ordered = desc ? [...thread.turns].reverse() : [...thread.turns];
        const offset = typeof params.cursor === "string" ? Number.parseInt(params.cursor, 10) || 0 : 0;
        const limit = typeof params.limit === "number" && params.limit > 0 ? params.limit : ordered.length;
        const slice = ordered.slice(offset, offset + limit);
        const nextOffset = offset + slice.length;
        this.sendResponse(socket, id, {
          data: slice.map((turn) => ({
            id: turn.id,
            items: [],
            itemsView: "notLoaded",
            status: turn.status,
            error: null,
            startedAt: turn.startedAt,
            completedAt: turn.completedAt,
            durationMs: turn.completedAt !== null ? Math.max(0, (turn.completedAt - turn.startedAt) * 1000) : null,
          })),
          nextCursor: nextOffset < ordered.length ? String(nextOffset) : null,
        });
        return;
      }
      case "thread/items/list": {
        const threadId = typeof params.threadId === "string" ? params.threadId : "";
        const turnId = typeof params.turnId === "string" ? params.turnId : "";
        const thread = this.threads.get(threadId);
        const turn = thread?.turns.find((candidate) => candidate.id === turnId);
        if (!thread || !turn) {
          this.sendError(socket, id, -32004, `Turn ${turnId} not found`);
          return;
        }
        // Snapshot the items at arrival time so a held read deterministically
        // returns the stale pre-delta state after live deltas overtake it.
        const desc = params.sortDirection === "desc";
        const ordered = desc ? [...turn.items].reverse() : [...turn.items];
        const cursor = params.cursor;
        let startIndex = 0;
        if (typeof cursor === "string") {
          startIndex = Number.parseInt(cursor, 10) || 0;
        } else if (cursor && typeof cursor === "object" && "itemId" in cursor && typeof cursor.itemId === "string") {
          const found = ordered.findIndex((item) => item.id === cursor.itemId);
          startIndex = found >= 0 ? found + 1 : ordered.length;
        }
        const limit = typeof params.limit === "number" && params.limit > 0 ? params.limit : ordered.length;
        const slice = ordered.slice(startIndex, startIndex + limit).map((item) => {
          const { startedAtMs, ...wireItem } = structuredClone(item);
          return {
            turnId: turn.id,
            ...(startedAtMs !== undefined ? { startedAtMs } : {}),
            item: wireItem,
          };
        });
        const nextCursor = startIndex + slice.length < ordered.length ? String(startIndex + slice.length) : null;

        const deferOutput = params.deferOutput as { commandExecution?: unknown } | undefined;
        if (deferOutput?.commandExecution === true) {
          this.deferredOutputItemsCount += 1;
        }
        if (this.historyHold && (!this.historyHold.turnId || this.historyHold.turnId === turnId)) {
          if (this.historyHold.skipRemaining > 0) {
            this.historyHold.skipRemaining -= 1;
          } else {
            const hold = this.historyHold;
            this.historyHold = undefined;
            hold.arrived.resolve();
            await hold.release.promise;
          }
        }

        this.sendResponse(socket, id, { data: slice, nextCursor });
        return;
      }
      case "turn/start": {
        const threadId = typeof params.threadId === "string" ? params.threadId : "";
        const thread = this.threads.get(threadId);
        if (!thread) {
          this.sendError(socket, id, -32004, `Thread ${threadId} not found`);
          return;
        }
        const prompt = extractPromptText(params.input);
        const turnId = `controlled-turn-${++this.turnCounter}`;
        const now = Math.floor(Date.now() / 1000);
        const newTurn: ControlledCodexTurn = {
          id: turnId,
          status: "inProgress",
          startedAt: now,
          completedAt: null,
          items: [
            {
              id: `user-${turnId}`,
              type: "userMessage",
              content: [{ type: "text", text: prompt }],
              startedAtMs: Date.now(),
            },
          ],
        };
        thread.turns.push(newTurn);
        const acceptDeferred = Promise.withResolvers<void>();
        const handle: TurnStartHandle = {
          threadId,
          turnId,
          prompt,
          accept: () => acceptDeferred.resolve(),
        };
        const waiterIndex = this.turnStartWaiters.findIndex((entry) => entry.threadId === threadId);
        if (waiterIndex >= 0) {
          const waiter = this.turnStartWaiters.splice(waiterIndex, 1)[0]!;
          waiter.deferred.resolve(handle);
        } else {
          this.bufferedTurnStarts.push(handle);
        }
        await acceptDeferred.promise;
        this.sendResponse(socket, id, {
          turn: {
            id: turnId,
            items: [],
            itemsView: "complete",
            status: "inProgress",
            error: null,
            startedAt: now,
            completedAt: null,
            durationMs: null,
          },
        });
        return;
      }
      case "thread/resume": {
        const threadId = typeof params.threadId === "string" ? params.threadId : "";
        const thread = this.threads.get(threadId);
        if (!thread) {
          this.sendError(socket, id, -32004, `Thread ${threadId} not found`);
          return;
        }
        this.sendResponse(socket, id, { thread: this.formatThread(thread, true) });
        return;
      }
      case "thread/name/set":
      case "thread/settings/update":
      case "config/value/write":
      case "thread/inject_items": {
        this.sendResponse(socket, id, {});
        return;
      }
      default: {
        this.sendResponse(socket, id, {});
      }
    }
  }
}
