import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import {
  isTokenMiserCodeModeAcceptancePayload,
  isTokenMiserCodeModeOutputPayload,
  isTokenMiserPostToolUseAcceptancePayload,
  isTokenMiserPostToolUsePayload,
  type TokenMiserCodeModeAcceptancePayload,
  type TokenMiserCodeModeReductionOutput,
  type TokenMiserHookOutput,
  type TokenMiserPostToolUseAcceptancePayload,
} from "./token-miser-types.js";
import type { TokenMiserService } from "./token-miser-service.js";
import type { TokenMiserStagedObject } from "./token-miser-store.js";

const MAX_HOOK_REQUEST_BYTES = 32 * 1024 * 1024;
const DEFAULT_CODE_MODE_ACCEPTANCE_TIMEOUT_MS = 60_000;
const MAX_RECENT_CODEX_HOOKS = 128;
export const TOKEN_MISER_CODE_MODE_REDUCER_DESCRIPTOR_FILENAME_PREFIX =
  "code-mode-reducer";
export const TOKEN_MISER_BRIDGE_DESCRIPTOR_FILENAME =
  "token-miser-bridge-v1.json";
export const TOKEN_MISER_BRIDGE_DESCRIPTOR_ENV =
  "PWRAGENT_TOKEN_MISER_BRIDGE_DESCRIPTOR_PATH";
export const TOKEN_MISER_MANAGED_IDENTITY =
  "pwrdrvr.pwragent.token-miser";

function tokenMiserRuntimeDirectory(
  stateDir: string,
  instanceId: string,
): string {
  return path.join(stateDir, "runtimes", instanceId);
}

export function getTokenMiserBridgeDescriptorPath(
  stateDir: string,
  instanceId: string,
): string {
  return path.join(
    tokenMiserRuntimeDirectory(stateDir, instanceId),
    TOKEN_MISER_BRIDGE_DESCRIPTOR_FILENAME,
  );
}

export function getTokenMiserCodeModeReducerDescriptorPath(
  stateDir: string,
  instanceId: string,
): string {
  return path.join(
    tokenMiserRuntimeDirectory(stateDir, instanceId),
    `${TOKEN_MISER_CODE_MODE_REDUCER_DESCRIPTOR_FILENAME_PREFIX}-v1.json`,
  );
}

export type TokenMiserBridgeDescriptor = {
  version: 1;
  identity: typeof TOKEN_MISER_MANAGED_IDENTITY;
  activation_nonce: string;
  url: string;
  acceptance_url: string;
  token: string;
};

export type TokenMiserCodeModeReducerDescriptor = {
  version: 1;
  url: string;
  acceptance_url: string;
  token: string;
};

type PendingReductionIdentity = {
  kind: "code_mode";
  payload: Omit<TokenMiserCodeModeAcceptancePayload, "version" | "response_id">;
} | {
  kind: "post_tool_use";
  payload: Omit<
    TokenMiserPostToolUseAcceptancePayload,
    "version" | "response_id"
  >;
};

type PendingReduction = {
  identity: PendingReductionIdentity;
  staged: TokenMiserStagedObject;
  state: "pending" | "committing" | "committed" | "discarding";
  timer?: NodeJS.Timeout;
  commitPromise?: Promise<void>;
  discardPromise?: Promise<void>;
};

export type AntigravityPreToolUseHookOutput = {
  decision: "ask";
  overwrite?: {
    CommandLine: string;
  };
};

export type CodexPreToolUseHookOutput = {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    permissionDecision: "allow";
    updatedInput: {
      command: string;
      [key: string]: unknown;
    };
  };
};

export type OpenCodePreToolUseHookOutput = {
  command?: string;
};

export function parseOpenCodePreToolUsePayload(payload: unknown): {
  sessionId: string;
  toolUseId: string;
  toolName: string;
  command: string;
} | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  const toolName = typeof record.tool === "string" ? record.tool.trim() : "";
  if (toolName !== "bash") return undefined;
  const sessionId = typeof record.sessionID === "string" ? record.sessionID.trim() : "";
  const toolUseId = typeof record.callID === "string" ? record.callID.trim() : "";
  const command = typeof record.command === "string" ? record.command : "";
  if (!sessionId || !toolUseId || !command) return undefined;
  return { sessionId, toolUseId, toolName, command };
}

export function parseOpenCodePostToolUsePayload(payload: unknown): {
  sessionId: string;
  toolUseId: string;
  output: string;
} | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const record = payload as Record<string, unknown>;
  const toolName = typeof record.tool === "string" ? record.tool.trim() : "";
  if (toolName !== "bash") return undefined;
  const sessionId = typeof record.sessionID === "string" ? record.sessionID.trim() : "";
  const toolUseId = typeof record.callID === "string" ? record.callID.trim() : "";
  if (!sessionId || !toolUseId) return undefined;
  return {
    sessionId,
    toolUseId,
    output: typeof record.output === "string" ? record.output : "",
  };
}

export function parseCodexPreToolUsePayload(payload: unknown): {
  threadId: string;
  turnId: string;
  toolUseId: string;
  command: string;
  tty: boolean;
  toolInput: Record<string, unknown>;
} | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  if (record.hook_event_name !== "PreToolUse" || record.tool_name !== "Bash") {
    return undefined;
  }
  const threadId = typeof record.session_id === "string" ? record.session_id.trim() : "";
  const toolUseId = typeof record.tool_use_id === "string" ? record.tool_use_id.trim() : "";
  const turnId = typeof record.turn_id === "string" ? record.turn_id.trim() : "";
  const toolInput = record.tool_input && typeof record.tool_input === "object" && !Array.isArray(record.tool_input)
    ? record.tool_input as Record<string, unknown>
    : undefined;
  const command = typeof toolInput?.command === "string" ? toolInput.command : "";
  if (!threadId || !toolUseId || !command || !toolInput) {
    return undefined;
  }
  return {
    threadId,
    turnId,
    toolUseId,
    command,
    tty: toolInput.tty === true,
    toolInput,
  };
}

export function buildCodexPreToolUseRewriteOutput(
  toolInput: Record<string, unknown>,
  wrappedCommand: string,
): CodexPreToolUseHookOutput {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      updatedInput: {
        ...toolInput,
        command: wrappedCommand,
      },
    },
  };
}

export function parseCodexPostToolUsePayload(payload: unknown): {
  threadId: string;
  toolUseId: string;
  toolResponse: unknown;
} | undefined {
  if (!payload || typeof payload !== "object") {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  if (record.hook_event_name !== "PostToolUse" || record.tool_name !== "Bash") {
    return undefined;
  }
  const threadId = typeof record.session_id === "string" ? record.session_id.trim() : "";
  const toolUseId = typeof record.tool_use_id === "string" ? record.tool_use_id.trim() : "";
  if (!threadId || !toolUseId) {
    return undefined;
  }
  return {
    threadId,
    toolUseId,
    toolResponse: record.tool_response,
  };
}

class CodexHookEvents<T> {
  private readonly pending = new Map<string, Promise<T>>();
  private readonly recent = new Map<string, Promise<T>>();

  run(payload: unknown, handle: (payload: unknown) => Promise<T>): Promise<T> {
    const event = payload as { session_id?: unknown; turn_id?: unknown; tool_use_id?: unknown } | null;
    if (typeof event?.session_id !== "string" || typeof event.tool_use_id !== "string") return handle(payload);
    const key = JSON.stringify([event.session_id, event.turn_id, event.tool_use_id]);
    const cached = this.pending.get(key) ?? this.recent.get(key);
    if (cached) return cached;
    const result = handle(payload);
    this.pending.set(key, result);
    const remember = () => {
      // An event still running must survive unrelated traffic, and an event
      // finishing after shutdown must not repopulate a reopened bridge.
      if (this.pending.get(key) !== result) return;
      this.pending.delete(key);
      this.recent.set(key, result);
      if (this.recent.size > MAX_RECENT_CODEX_HOOKS) this.recent.delete(this.recent.keys().next().value!);
    };
    void result.then(remember, remember);
    return result;
  }

  clear(): void {
    this.pending.clear();
    this.recent.clear();
  }
}

export class TokenMiserHookBridge {
  private server?: ReturnType<typeof createServer>;
  private descriptor?: TokenMiserBridgeDescriptor;
  private closing?: Promise<void>;
  private shuttingDown = false;
  private readonly pendingReductions = new Map<
    string,
    PendingReduction
  >();
  private readonly codexPreToolUse = new CodexHookEvents<CodexPreToolUseHookOutput | undefined>();
  private readonly codexPostToolUse = new CodexHookEvents<void>();
  private readonly acceptanceTimeoutMs: number;
  readonly bridgeDescriptorPath: string;
  readonly codeModeReducerDescriptorPath: string;
  readonly activationNonce: string;

  constructor(
    private readonly options: {
      stateDir: string;
      service: TokenMiserService;
      handleAntigravityPreToolUse?: (
        payload: unknown,
      ) => Promise<AntigravityPreToolUseHookOutput>;
      handleOpenCodePreToolUse?: (
        payload: unknown,
      ) => Promise<OpenCodePreToolUseHookOutput | undefined>;
      handleOpenCodePostToolUse?: (
        payload: unknown,
      ) => Promise<void>;
      handleCodexPreToolUse?: (
        payload: unknown,
      ) => Promise<CodexPreToolUseHookOutput | undefined>;
      handleCodexPostToolUse?: (
        payload: unknown,
      ) => Promise<void>;
      codeModeAcceptanceTimeoutMs?: number;
      instanceId?: string;
      activationNonce?: string;
    },
  ) {
    this.acceptanceTimeoutMs =
      options.codeModeAcceptanceTimeoutMs
      ?? DEFAULT_CODE_MODE_ACCEPTANCE_TIMEOUT_MS;
    this.activationNonce =
      options.activationNonce ?? randomBytes(32).toString("base64url");
    const instanceId = options.instanceId ?? `${process.pid}-${randomUUID()}`;
    this.bridgeDescriptorPath = getTokenMiserBridgeDescriptorPath(
      options.stateDir,
      instanceId,
    );
    this.codeModeReducerDescriptorPath =
      getTokenMiserCodeModeReducerDescriptorPath(options.stateDir, instanceId);
  }

  async start(): Promise<TokenMiserBridgeDescriptor> {
    if (this.closing) {
      await this.closing;
    }
    if (this.descriptor) {
      return this.descriptor;
    }
    // Memoize the in-flight start. There are four awaits before `descriptor` is
    // assigned, and two ungated callers (thread start and the config-write
    // listener), so without this two callers bind two listeners and the second
    // overwrites the reference to the first, leaking it past close().
    this.starting ??= this.startOnce().finally(() => {
      this.starting = undefined;
    });
    return await this.starting;
  }

  private starting?: Promise<TokenMiserBridgeDescriptor>;

  private async startOnce(): Promise<TokenMiserBridgeDescriptor> {
    this.shuttingDown = false;
    await fs.mkdir(path.dirname(this.bridgeDescriptorPath), {
      recursive: true,
      mode: 0o700,
    });
    const token = randomBytes(32).toString("base64url");
    const server = createServer((request, response) => {
      void this.handleRequest(request, response, token);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("Token Miser bridge did not receive a TCP address.");
    }
    this.server = server;
    const descriptor = {
      version: 1,
      identity: TOKEN_MISER_MANAGED_IDENTITY,
      activation_nonce: this.activationNonce,
      url: `http://127.0.0.1:${address.port}/v1/post-tool-use`,
      acceptance_url:
        `http://127.0.0.1:${address.port}/v1/accept-code-mode-output`,
      token,
    } satisfies TokenMiserBridgeDescriptor;
    const codeModeDescriptor = {
      version: 1,
      url: `http://127.0.0.1:${address.port}/v1/reduce-code-mode-output`,
      acceptance_url:
        `http://127.0.0.1:${address.port}/v1/accept-code-mode-output`,
      token,
    } satisfies TokenMiserCodeModeReducerDescriptor;
    try {
      await Promise.all([
        writePrivateJsonAtomic(
          this.bridgeDescriptorPath,
          descriptor,
        ),
        writePrivateJsonAtomic(
          this.codeModeReducerDescriptorPath,
          codeModeDescriptor,
        ),
      ]);
    } catch (error) {
      this.server = undefined;
      await Promise.all([
        fs.rm(this.bridgeDescriptorPath, { force: true }),
        fs.rm(
          this.codeModeReducerDescriptorPath,
          { force: true },
        ),
        new Promise<void>((resolve) => server.close(() => resolve())),
      ]);
      throw error;
    }
    this.descriptor = descriptor;
    return descriptor;
  }

  async close(): Promise<void> {
    this.closing ??= this.closeOnce().finally(() => {
      this.closing = undefined;
    });
    await this.closing;
  }

  private async closeOnce(): Promise<void> {
    await this.starting?.catch(() => undefined);
    this.shuttingDown = true;
    const server = this.server;
    this.server = undefined;
    this.descriptor = undefined;
    this.codexPreToolUse.clear();
    this.codexPostToolUse.clear();
    await this.disposePendingReductions();
    await Promise.all([
      fs.rm(this.bridgeDescriptorPath, { force: true }),
      fs.rm(
        this.codeModeReducerDescriptorPath,
        { force: true },
      ),
    ]);
    if (!server) {
      return;
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handleRequest(
    request: IncomingMessage,
    response: ServerResponse,
    token: string,
  ): Promise<void> {
    if (
      request.method !== "POST"
      || this.shuttingDown
      || !isAuthorized(request.headers.authorization, token)
    ) {
      sendJson(response, 404, { error: "not_found" });
      return;
    }
    if (request.url === "/v1/reduce-code-mode-output") {
      await this.handleCodeModeRequest(request, response);
      return;
    }
    if (request.url === "/v1/accept-code-mode-output") {
      await this.handleReductionAcceptance(request, response);
      return;
    }
    if (request.url === "/v1/antigravity/pre-tool-use") {
      await this.handleAntigravityPreToolUseRequest(request, response);
      return;
    }
    if (request.url === "/v1/opencode/pre-tool-use") {
      await this.handleOpenCodePreToolUseRequest(request, response);
      return;
    }
    if (request.url === "/v1/opencode/post-tool-use") {
      await this.handleOpenCodePostToolUseRequest(request, response);
      return;
    }
    if (request.url === "/v1/codex/pre-tool-use") {
      await this.handleCodexPreToolUseRequest(request, response);
      return;
    }
    if (request.url === "/v1/codex/post-tool-use") {
      await this.handleCodexPostToolUseRequest(request, response);
      return;
    }
    if (request.url !== "/v1/post-tool-use") {
      sendJson(response, 404, { error: "not_found" });
      return;
    }
    try {
      const body = await readBody(request);
      const payload: unknown = JSON.parse(body);
      if (!isTokenMiserPostToolUsePayload(payload)) {
        sendJson(response, 400, { error: "invalid_hook_payload" });
        return;
      }
      if (payload.is_code_mode_nested !== false) {
        await this.options.service.captureNestedPostToolUse(payload)
          .catch(() => undefined);
        sendJson(response, 200, { hookOutput: null });
        return;
      }
      const controller = new AbortController();
      const abortRequest = () => controller.abort();
      request.once("aborted", abortRequest);
      response.once("close", () => {
        if (!response.writableFinished) {
          abortRequest();
        }
      });
      if (request.aborted || request.socket.destroyed || response.destroyed) {
        abortRequest();
      }
      const prepared = await this.options.service.preparePostToolUse(
        payload,
        { signal: controller.signal },
      );
      if (!prepared) {
        sendJson(response, 200, { hookOutput: null });
        return;
      }
      await prepared.staged.persist();
      if (request.socket.destroyed || response.destroyed) {
        abortRequest();
      }
      if (controller.signal.aborted || this.shuttingDown) {
        await prepared.staged.discard();
        return;
      }
      this.registerPendingReduction(
        prepared.responseId,
        {
          kind: "post_tool_use",
          payload: {
            session_id: payload.session_id,
            turn_id: payload.turn_id,
            tool_use_id: payload.tool_use_id,
          },
        },
        prepared.staged,
      );
      const delivered = await sendJsonAndWait(response, 200, {
        hookOutput: prepared.hookOutput,
      });
      if (!delivered) {
        await this.discardPendingReduction(prepared.responseId);
      }
    } catch (error) {
      const status = error instanceof RequestTooLargeError ? 413 : 500;
      sendJson(response, status, { error: "token_miser_unavailable" });
    }
  }

  private async handleCodeModeRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const body = await readBody(request);
      const payload: unknown = JSON.parse(body);
      if (!isTokenMiserCodeModeOutputPayload(payload)) {
        // A null replacement is an explicit fail-open response in protocol v1.
        // In particular, never flatten image/audio/encrypted items into text.
        sendJson(response, 200, { replacement: null });
        return;
      }
      const controller = new AbortController();
      const abortRequest = () => controller.abort();
      request.once("aborted", abortRequest);
      response.once("close", () => {
        if (!response.writableFinished) {
          abortRequest();
        }
      });
      if (request.aborted || request.socket.destroyed || response.destroyed) {
        abortRequest();
      }
      const prepared = await this.options.service.prepareCodeModeOutput(
        payload,
        { signal: controller.signal },
      );
      if (!prepared) {
        sendJson(response, 200, { replacement: null });
        return;
      }
      await prepared.staged.persist();
      if (request.socket.destroyed || response.destroyed) {
        abortRequest();
      }
      if (controller.signal.aborted || this.shuttingDown) {
        await prepared.staged.discard();
        return;
      }
      const responseId = prepared.response.response_id;
      this.registerPendingReduction(
        responseId,
        {
          kind: "code_mode",
          payload: {
            thread_id: payload.thread_id,
            turn_id: payload.turn_id,
            call_id: payload.call_id,
            cell_id: payload.cell_id,
          },
        },
        prepared.staged,
      );
      const delivered = await sendJsonAndWait(
        response,
        200,
        prepared.response,
      );
      if (!delivered) {
        await this.discardPendingReduction(responseId);
        return;
      }
    } catch (error) {
      const status = error instanceof RequestTooLargeError ? 413 : 500;
      sendJson(response, status, { error: "token_miser_unavailable" });
    }
  }

  private async handleAntigravityPreToolUseRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const body = await readBody(request);
      const payload: unknown = JSON.parse(body);
      const hookOutput = this.options.handleAntigravityPreToolUse
        ? await this.options.handleAntigravityPreToolUse(payload)
            .catch((): AntigravityPreToolUseHookOutput => ({ decision: "ask" }))
        : { decision: "ask" as const };
      sendJson(response, 200, { hookOutput });
    } catch (error) {
      const status = error instanceof RequestTooLargeError ? 413 : 200;
      sendJson(response, status, { hookOutput: { decision: "ask" } });
    }
  }

  private async handleOpenCodePreToolUseRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const body = await readBody(request);
      const payload: unknown = JSON.parse(body);
      const hookOutput = this.options.handleOpenCodePreToolUse
        ? await this.options.handleOpenCodePreToolUse(payload)
            .catch((): undefined => undefined)
        : undefined;
      sendJson(response, 200, { hookOutput: hookOutput ?? null });
    } catch (error) {
      const status = error instanceof RequestTooLargeError ? 413 : 200;
      sendJson(response, status, { hookOutput: null });
    }
  }

  private async handleOpenCodePostToolUseRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const body = await readBody(request);
      const payload: unknown = JSON.parse(body);
      if (this.options.handleOpenCodePostToolUse) {
        await this.options.handleOpenCodePostToolUse(payload)
          .catch(() => undefined);
      }
      sendJson(response, 200, { hookOutput: null });
    } catch (error) {
      const status = error instanceof RequestTooLargeError ? 413 : 200;
      sendJson(response, status, { hookOutput: null });
    }
  }

  private async handleCodexPreToolUseRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const body = await readBody(request);
      const payload: unknown = JSON.parse(body);
      const hookOutput = this.options.handleCodexPreToolUse
        ? await this.codexPreToolUse.run(payload, this.options.handleCodexPreToolUse)
            .catch((): undefined => undefined)
        : undefined;
      sendJson(response, 200, { hookOutput: hookOutput ?? null });
    } catch (error) {
      const status = error instanceof RequestTooLargeError ? 413 : 200;
      sendJson(response, status, { hookOutput: null });
    }
  }

  private async handleCodexPostToolUseRequest(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const body = await readBody(request);
      const payload: unknown = JSON.parse(body);
      if (this.options.handleCodexPostToolUse) {
        await this.codexPostToolUse.run(payload, this.options.handleCodexPostToolUse)
          .catch(() => undefined);
      }
      sendJson(response, 200, { hookOutput: null });
    } catch (error) {
      const status = error instanceof RequestTooLargeError ? 413 : 200;
      sendJson(response, status, { hookOutput: null });
    }
  }

  private async handleReductionAcceptance(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    try {
      const body = await readBody(request);
      const payload: unknown = JSON.parse(body);
      const acceptance = parseAcceptance(payload);
      if (!acceptance) {
        sendJson(response, 400, { error: "invalid_acceptance_payload" });
        return;
      }
      const { identity, responseId } = acceptance;
      const pending = this.pendingReductions.get(responseId);
      if (!pending || !acceptanceIdentityMatches(pending, identity)) {
        sendJson(response, 404, { error: "acceptance_not_found" });
        return;
      }
      await this.commitPendingReduction(responseId, pending);
      sendJson(response, 200, { accepted: true });
    } catch (error) {
      const status = error instanceof RequestTooLargeError ? 413 : 500;
      sendJson(response, status, { error: "token_miser_unavailable" });
    }
  }

  private registerPendingReduction(
    responseId: string,
    identity: PendingReductionIdentity,
    staged: TokenMiserStagedObject,
  ): void {
    const previous = this.pendingReductions.get(responseId);
    if (previous) {
      clearPendingTimer(previous);
      void previous.staged.discard().catch(() => undefined);
    }
    const pending: PendingReduction = {
      identity,
      staged,
      state: "pending",
    };
    this.schedulePendingDiscard(responseId, pending);
    this.pendingReductions.set(responseId, pending);
  }

  private async commitPendingReduction(
    responseId: string,
    pending: PendingReduction,
  ): Promise<void> {
    if (pending.state === "committed") {
      return;
    }
    if (pending.state === "committing") {
      await pending.commitPromise;
      return;
    }
    if (pending.state !== "pending") {
      throw new Error("Token Miser reduction is no longer pending.");
    }
    clearPendingTimer(pending);
    pending.state = "committing";
    pending.commitPromise = pending.staged.commit()
      .then(() => {
        pending.state = "committed";
        pending.timer = setTimeout(() => {
          if (this.pendingReductions.get(responseId) === pending) {
            this.pendingReductions.delete(responseId);
          }
        }, this.acceptanceTimeoutMs);
        pending.timer.unref();
      })
      .catch((error: unknown) => {
        pending.state = "pending";
        pending.commitPromise = undefined;
        this.schedulePendingDiscard(responseId, pending);
        throw error;
      });
    await pending.commitPromise;
  }

  private async discardPendingReduction(
    responseId: string,
  ): Promise<void> {
    const pending = this.pendingReductions.get(responseId);
    if (!pending) {
      return;
    }
    if (pending.state === "discarding") {
      await pending.discardPromise;
      return;
    }
    if (pending.state !== "pending") {
      return;
    }
    pending.state = "discarding";
    clearPendingTimer(pending);
    pending.discardPromise = pending.staged.discard()
      .then(() => {
        if (this.pendingReductions.get(responseId) === pending) {
          this.pendingReductions.delete(responseId);
        }
      })
      .catch((error: unknown) => {
        pending.state = "pending";
        pending.discardPromise = undefined;
        if (!this.shuttingDown) {
          this.schedulePendingDiscard(responseId, pending);
        }
        throw error;
      });
    await pending.discardPromise;
  }

  private async disposePendingReductions(): Promise<void> {
    const pending = [...this.pendingReductions.entries()];
    await Promise.all(pending.map(async ([responseId, reduction]) => {
      clearPendingTimer(reduction);
      if (reduction.state === "committing") {
        await reduction.commitPromise?.catch(() => undefined);
        clearPendingTimer(reduction);
        const stateAfterCommit = reduction.state as PendingReduction["state"];
        if (stateAfterCommit === "pending") {
          await this.discardPendingReduction(responseId)
            .catch(() => undefined);
          return;
        }
        this.pendingReductions.delete(responseId);
        return;
      }
      if (reduction.state === "discarding") {
        await reduction.discardPromise?.catch(() => undefined);
        clearPendingTimer(reduction);
      }
      const stateAfterDiscard = reduction.state as PendingReduction["state"];
      if (stateAfterDiscard === "pending") {
        await this.discardPendingReduction(responseId)
          .catch(() => undefined);
        return;
      }
      this.pendingReductions.delete(responseId);
    }));
  }

  private schedulePendingDiscard(
    responseId: string,
    pending: PendingReduction,
  ): void {
    clearPendingTimer(pending);
    pending.timer = setTimeout(() => {
      void this.discardPendingReduction(responseId)
        .catch(() => undefined);
    }, this.acceptanceTimeoutMs);
    pending.timer.unref();
  }
}

function parseAcceptance(
  payload: unknown,
): { identity: PendingReductionIdentity; responseId: string } | undefined {
  if (isTokenMiserCodeModeAcceptancePayload(payload)) {
    return {
      responseId: payload.response_id,
      identity: {
        kind: "code_mode",
        payload: {
          thread_id: payload.thread_id,
          turn_id: payload.turn_id,
          call_id: payload.call_id,
          cell_id: payload.cell_id,
        },
      },
    };
  }
  if (isTokenMiserPostToolUseAcceptancePayload(payload)) {
    return {
      responseId: payload.response_id,
      identity: {
        kind: "post_tool_use",
        payload: {
          session_id: payload.session_id,
          turn_id: payload.turn_id,
          tool_use_id: payload.tool_use_id,
        },
      },
    };
  }
  return undefined;
}

function acceptanceIdentityMatches(
  pending: PendingReduction,
  identity: PendingReductionIdentity,
): boolean {
  if (pending.identity.kind !== identity.kind) {
    return false;
  }
  if (
    pending.identity.kind === "code_mode"
    && identity.kind === "code_mode"
  ) {
    return (
      pending.identity.payload.thread_id === identity.payload.thread_id
      && pending.identity.payload.turn_id === identity.payload.turn_id
      && pending.identity.payload.call_id === identity.payload.call_id
      && pending.identity.payload.cell_id === identity.payload.cell_id
    );
  }
  if (
    pending.identity.kind === "post_tool_use"
    && identity.kind === "post_tool_use"
  ) {
    return (
      pending.identity.payload.session_id === identity.payload.session_id
      && pending.identity.payload.turn_id === identity.payload.turn_id
      && pending.identity.payload.tool_use_id === identity.payload.tool_use_id
    );
  }
  return false;
}

function clearPendingTimer(pending: PendingReduction): void {
  if (pending.timer) {
    clearTimeout(pending.timer);
    pending.timer = undefined;
  }
}

function isAuthorized(header: string | undefined, token: string): boolean {
  const prefix = "Bearer ";
  if (!header?.startsWith(prefix)) {
    return false;
  }
  const supplied = Buffer.from(header.slice(prefix.length));
  const expected = Buffer.from(token);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > MAX_HOOK_REQUEST_BYTES) {
      throw new RequestTooLargeError();
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(
  response: ServerResponse,
  status: number,
  body: {
    accepted?: boolean;
    hookOutput?:
      | TokenMiserHookOutput
      | AntigravityPreToolUseHookOutput
      | CodexPreToolUseHookOutput
      | OpenCodePreToolUseHookOutput
      | null;
    replacement?: TokenMiserCodeModeReductionOutput["replacement"];
    response_id?: string;
    error?: string;
  },
): void {
  if (response.destroyed || response.writableEnded) {
    return;
  }
  const contents = `${JSON.stringify(body)}\n`;
  try {
    response.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(contents),
      "Cache-Control": "no-store",
    });
    response.end(contents);
  } catch {
    // Codex owns the reducer timeout. A disconnected client has already taken
    // the protocol's fail-open path, so there is nothing left to send.
  }
}

async function sendJsonAndWait(
  response: ServerResponse,
  status: number,
  body: {
    hookOutput?: TokenMiserHookOutput | null;
    replacement?: TokenMiserCodeModeReductionOutput["replacement"];
    response_id?: string;
    error?: string;
  },
): Promise<boolean> {
  if (response.destroyed || response.writableEnded) {
    return false;
  }
  const contents = `${JSON.stringify(body)}\n`;
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (delivered: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve(delivered);
    };
    response.once("finish", () => finish(true));
    response.once("close", () => finish(response.writableFinished));
    response.once("error", () => finish(false));
    try {
      response.writeHead(status, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(contents),
        "Cache-Control": "no-store",
      });
      response.end(contents);
    } catch {
      finish(false);
    }
  });
}

async function writePrivateJsonAtomic(
  filePath: string,
  value: TokenMiserBridgeDescriptor | TokenMiserCodeModeReducerDescriptor,
): Promise<void> {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(value)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await fs.rename(temporaryPath, filePath);
}

class RequestTooLargeError extends Error {}
