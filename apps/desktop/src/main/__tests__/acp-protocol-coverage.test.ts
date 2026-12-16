import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcpAgentClient } from "../acp/acp-client";
import { AcpClientRequestHandler } from "../acp/acp-client-request-handler";
import {
  AcpClientTerminalHost,
  type AcpClientTerminalChildProcess,
} from "../acp/acp-client-terminals";
import { AcpMcpBridge } from "../acp/acp-mcp-bridge";
import {
  isV2InitializeResponse,
  parseAcpInitializeResponse,
  shouldFallbackToV1Initialize,
  validateAcpElicitationUrl,
} from "../acp/acp-protocol-schemas";
import { AcpRegistryService, normalizeRegistry } from "../acp/acp-registry-service";
import { normalizeAcpRuntimeCapabilities } from "../acp/acp-runtime-capabilities";
import { readAcpContextTokens, readAcpUsageCost } from "../acp/acp-live-notifications";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
import { AcpStdioJsonRpcTransport } from "../acp/acp-stdio-transport";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import { federationEventClassForMethod } from "../federation/federation-runtime";
import { AcpSessionStore } from "../storage/acp-session-store";
import { openInMemoryStateDb } from "./sqlite-test-utils";

let tempDir: string;
let workspaceDir: string;
let outsideDir: string;

beforeEach(() => {
  tempDir = mkdtempSync(path.join(os.tmpdir(), "pwragent-acp-coverage-"));
  workspaceDir = path.join(tempDir, "workspace");
  outsideDir = path.join(tempDir, "outside");
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

function createFakeChildProcess(options: {
  chunks?: Array<Buffer | string>;
  exitCode?: number | null;
  signalCode?: NodeJS.Signals | null;
  autoClose?: boolean;
} = {}): AcpClientTerminalChildProcess & {
  stdout: PassThrough;
  stderr: PassThrough;
  emit: EventEmitter["emit"];
  finish: (code?: number | null, signal?: NodeJS.Signals | null) => void;
} {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const child = Object.assign(emitter, {
    pid: 99_999_999,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout,
    stderr,
    kill(signal?: NodeJS.Signals): boolean {
      child.signalCode = signal ?? "SIGTERM";
      stdout.end();
      stderr.end();
      emitter.emit("close");
      return true;
    },
    finish(code: number | null = 0, signal: NodeJS.Signals | null = null): void {
      child.exitCode = code;
      child.signalCode = signal;
      stdout.end();
      stderr.end();
      emitter.emit("close");
    },
  });

  if (options.chunks) {
    for (const chunk of options.chunks) {
      stdout.write(chunk);
    }
  }
  if (options.autoClose !== false) {
    queueMicrotask(() => {
      child.finish(options.exitCode ?? 0, options.signalCode ?? null);
    });
  }
  return child;
}

describe("ACP dual-generation v1/v2 negotiation & schemas", () => {
  it("detects v2 by presence of info (not protocolVersion) and normalizes v2 capabilities", () => {
    // Antigravity-like v1 payload echoing protocolVersion 2 must remain v1.
    const echoedV1 = {
      protocolVersion: 2,
      agentInfo: { name: "Antigravity ACP Server", version: "1.5.19" },
      agentCapabilities: {
        loadSession: true,
        sessionCapabilities: { resume: {}, close: {}, additionalDirectories: {} },
      },
    };
    expect(isV2InitializeResponse(echoedV1)).toBe(false);
    const parsedV1 = parseAcpInitializeResponse(echoedV1);
    expect(parsedV1?.protocolGeneration).toBe(1);
    expect(parsedV1?.agentCapabilities.session?.resume).toBe(true);
    expect(parsedV1?.agentCapabilities.session?.additionalDirectories).toBe(true);

    // True v2 payload carrying `info` + `capabilities`.
    const v2Response = {
      protocolVersion: 2,
      info: { name: "Future Agent", version: "2.0.0" },
      capabilities: {
        session: {
          delete: {},
          fork: {},
          additionalDirectories: {},
          prompt: { image: {}, audio: {}, embeddedContext: {} },
          mcp: { http: {}, acp: {} },
        },
        providers: {},
      },
      authMethods: [
        {
          methodId: "oauth-login",
          name: "OAuth Login",
          type: "terminal",
          args: ["login"],
          env: [{ name: "AUTH_MODE", value: "oauth" }],
        },
      ],
    };
    expect(isV2InitializeResponse(v2Response)).toBe(true);
    const parsedV2 = parseAcpInitializeResponse(v2Response);
    expect(parsedV2?.protocolGeneration).toBe(2);
    expect(parsedV2?.agentCapabilities.loadSession).toBe(true);
    expect(parsedV2?.agentCapabilities.session).toMatchObject({
      list: true,
      resume: true,
      close: true,
      delete: true,
      fork: true,
      additionalDirectories: true,
    });
    expect(parsedV2?.agentCapabilities.mcp?.acp).toBe(true);
    expect(parsedV2?.agentCapabilities.providers).toBe(true);
    expect(parsedV2?.authMethods[0]).toMatchObject({
      id: "oauth-login",
      type: "terminal",
      env: { AUTH_MODE: "oauth" },
    });
  });

  it("transparently falls back to protocolVersion 1 when an agent rejects v2 initialize", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transport = new FakeAcpAgentTransport();
    const origRequest = transport.request.bind(transport);
    let initAttempts = 0;
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeoutMs) => {
      if (method === "initialize") {
        initAttempts += 1;
        if (params?.protocolVersion === 2) {
          throw Object.assign(new Error("Unsupported protocol version 2"), { code: -32602 });
        }
        return {
          protocolVersion: 1,
          agentInfo: { name: "Legacy v1 Agent", version: "1.0.0" },
          agentCapabilities: { loadSession: true },
        };
      }
      return await origRequest(method, params, timeoutMs);
    });

    const client = new AcpAgentClient({
      backendId: "acp:legacy",
      store,
      transport,
    });
    await client.initialize();
    expect(initAttempts).toBe(2);
    expect(client.getProtocolGeneration()).toBe(1);
    await client.dispose();
    db.close();
  });

  it("handles v2 session/prompt ack + state_update idle settlement and providers/* RPCs", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 2,
        info: { name: "V2 Agent", version: "2.0.0-alpha.3" },
        capabilities: {
          session: { fork: {}, delete: {}, additionalDirectories: {} },
          providers: {},
        },
      },
    });
    const origRequest = transport.request.bind(transport);
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeoutMs) => {
      if (method === "session/prompt") {
        const sid = String(params?.sessionId);
        queueMicrotask(() => {
          transport.emitSessionUpdate(sid, {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Hello from ACP v2!" },
          });
          transport.emitSessionUpdate(sid, {
            sessionUpdate: "state_update",
            state: "idle",
            stopReason: "end_turn",
          });
        });
        return {}; // Immediate ack in ACP v2
      }
      if (method === "providers/list") {
        return {
          providers: [
            {
              providerId: "openai",
              supported: ["openai-responses"],
              required: false,
              current: { apiType: "openai-responses", baseUrl: "https://api.openai.com/v1" },
            },
          ],
        };
      }
      if (method === "providers/set" || method === "providers/disable") {
        return {};
      }
      return await origRequest(method, params, timeoutMs);
    });

    const client = new AcpAgentClient({
      backendId: "acp:v2-demo",
      store,
      transport,
    });
    await client.initialize();
    expect(client.getProtocolGeneration()).toBe(2);
    expect(client.supportsProviders()).toBe(true);

    const providers = await client.listProviders();
    expect(providers).toHaveLength(1);
    expect(providers[0]?.providerId).toBe("openai");
    await client.setProvider({
      providerId: "openai",
      apiType: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
      headers: { authorization: "Bearer test" },
    });
    await client.disableProvider("openai");

    const session = await client.startSession({
      cwd: workspaceDir,
      additionalDirectories: [outsideDir],
      executionMode: "default",
    });
    await client.prompt({ sessionId: session.sessionId, prompt: "Say hi" });
    expect(client.readReplay(session.sessionId).lastAssistantMessage).toBe("Hello from ACP v2!");

    await client.dispose();
    db.close();
  });
});

describe("ACP client FS & Terminal hosts wired into AcpAgentClient", () => {
  it("enforces realpathSync.native symlink containment, line slicing, and changed-path limits", async () => {
    const insideFile = path.join(workspaceDir, "notes.txt");
    writeFileSync(insideFile, "line1\nline2\nline3\nline4", "utf8");
    const outsideSecret = path.join(outsideDir, "secret.txt");
    writeFileSync(outsideSecret, "secret", "utf8");
    symlinkSync(outsideSecret, path.join(workspaceDir, "escape.txt"));
    symlinkSync(
      path.join(outsideDir, "nonexistent.txt"),
      path.join(workspaceDir, "dangling.txt"),
    );

    const handler = new AcpClientRequestHandler({
      executionMode: "full-access",
      workspaceRoots: [workspaceDir],
      maxChangedPaths: 2,
    });

    await expect(
      handler.readTextFile({ path: insideFile, line: 2, limit: 2 }),
    ).resolves.toEqual({
      outcome: "allowed",
      result: { content: "line2\nline3" },
    });
    await expect(
      handler.readTextFile({ path: path.join(workspaceDir, "escape.txt") }),
    ).resolves.toEqual({
      outcome: "denied",
      reason: "path-outside-workspace",
    });
    await expect(
      handler.writeTextFile({ path: path.join(workspaceDir, "dangling.txt"), content: "nope" }),
    ).resolves.toEqual({
      outcome: "denied",
      reason: "dangling-symlink",
    });

    await expect(
      handler.writeTextFile({ path: path.join(workspaceDir, "a.txt"), content: "a" }),
    ).resolves.toEqual({ outcome: "allowed" });
    await expect(
      handler.writeTextFile({ path: path.join(workspaceDir, "b.txt"), content: "b" }),
    ).resolves.toEqual({ outcome: "allowed" });
    // Updating an already-changed path does not consume a new slot.
    await expect(
      handler.writeTextFile({ path: path.join(workspaceDir, "a.txt"), content: "a2" }),
    ).resolves.toEqual({ outcome: "allowed" });
    // Third unique path hits the cap.
    await expect(
      handler.writeTextFile({ path: path.join(workspaceDir, "c.txt"), content: "c" }),
    ).resolves.toEqual({ outcome: "denied", reason: "changed-path-limit-exceeded" });
  });

  it("wires fs/* and terminal/* requests through AcpAgentClient with operator approval in default mode", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transport = new FakeAcpAgentTransport({
      initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
    const fakeSpawn = vi.fn(() =>
      createFakeChildProcess({
        chunks: [Buffer.from("hello 🚀 world", "utf8")],
        exitCode: 0,
      }),
    );
    const terminalHost = new AcpClientTerminalHost({ spawn: fakeSpawn });
    const asked: string[] = [];

    const client = new AcpAgentClient({
      backendId: "acp:opencode",
      store,
      transport,
      clientTerminalHost: terminalHost,
      onRequest: async (request) => {
        asked.push(String(request.params.acpMethod ?? request.method));
        return { decision: "accept" };
      },
    });
    await client.initialize();
    const session = await client.startSession({
      cwd: workspaceDir,
      executionMode: "default",
    });

    const targetFile = path.join(workspaceDir, "created.txt");
    await expect(
      transport.emitRequest("fs/write_text_file", {
        sessionId: session.sessionId,
        path: targetFile,
        content: "alpha\nbeta\ngamma",
      }),
    ).resolves.toEqual({});
    expect(readFileSync(targetFile, "utf8")).toBe("alpha\nbeta\ngamma");

    await expect(
      transport.emitRequest("fs/read_text_file", {
        sessionId: session.sessionId,
        path: targetFile,
        line: 2,
        limit: 1,
      }),
    ).resolves.toEqual({ content: "beta" });

    const created = (await transport.emitRequest("terminal/create", {
      sessionId: session.sessionId,
      command: "echo",
      args: ["hi"],
      cwd: workspaceDir,
    })) as { terminalId: string };
    expect(created.terminalId).toMatch(/^acp-term-/);

    const exitStatus = await transport.emitRequest("terminal/wait_for_exit", {
      sessionId: session.sessionId,
      terminalId: created.terminalId,
    });
    expect(exitStatus).toEqual({ exitCode: 0, signal: null });

    const output = await transport.emitRequest("terminal/output", {
      sessionId: session.sessionId,
      terminalId: created.terminalId,
    });
    expect(output).toEqual({
      output: "hello 🚀 world",
      truncated: false,
      exitStatus: { exitCode: 0, signal: null },
    });

    await expect(
      transport.emitRequest("terminal/release", {
        sessionId: session.sessionId,
        terminalId: created.terminalId,
      }),
    ).resolves.toEqual({});

    expect(asked).toEqual(["fs/write_text_file", "terminal/create"]);
    await client.dispose();
    db.close();
  });
});

describe("ACP MCP-over-ACP bridge, core RPCs, URL elicitation, dialects & allowlist", () => {
  it("bridges mcp/{connect,message,disconnect} to loopback Streamable HTTP endpoints", async () => {
    const calls: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
    const bridge = new AcpMcpBridge({
      resolveEndpoint: ({ serverId }) =>
        serverId === "pwragent"
          ? { serverId, url: "http://127.0.0.1:43210/mcp", headers: { authorization: "Bearer tok" } }
          : undefined,
      fetch: async (url, init) => {
        calls.push({ method: init.method, url, headers: init.headers });
        if (init.method === "DELETE") {
          return { ok: true, status: 204, headers: { get: () => null }, text: async () => "" };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: (name) => (name === "mcp-session-id" ? "mcp-sess-1" : null) },
          text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } }),
        };
      },
    });

    const { connectionId } = bridge.connect({ sessionId: "s1", serverId: "pwragent" });
    const response = await bridge.sendMessage({
      connectionId,
      message: { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    });
    expect(response).toMatchObject({ result: { protocolVersion: "2025-03-26" } });
    await bridge.disconnect({ connectionId });
    expect(calls.map((c) => c.method)).toEqual(["POST", "DELETE"]);
    expect(calls[1]?.headers["mcp-session-id"]).toBe("mcp-sess-1");
  });

  it("supports authenticate, logout, session/resume, session/fork, session/delete, and URL elicitation", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const completedElicitations: string[] = [];
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: {
            list: {},
            resume: {},
            fork: {},
            delete: {},
            close: {},
            additionalDirectories: {},
          },
          auth: { logout: {} },
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
        },
        authMethods: [{ id: "oauth", name: "OAuth", type: "agent" }],
      },
      authenticate: {},
      logout: {},
      "session/resume": { sessionId: "session-1" },
      "session/fork": { sessionId: "forked-session-2" },
      "session/delete": {},
    });

    const client = new AcpAgentClient({
      backendId: "acp:kimi",
      store,
      transport,
      onElicitationComplete: ({ elicitationId }) => completedElicitations.push(elicitationId),
      onRequest: async (request) => {
        if (request.method === "mcpServer/elicitation/request") {
          return { action: "accept" };
        }
        return { decision: "accept" };
      },
    });
    await client.initialize();
    expect(client.getAuthMethods()).toEqual([{ id: "oauth", name: "OAuth", type: "agent" }]);
    await client.authenticate("oauth");
    await client.logout();

    const session = await client.startSession({
      cwd: workspaceDir,
      additionalDirectories: [outsideDir],
      executionMode: "default",
    });
    await client.resumeSession(session);
    const forked = await client.forkSession({ sessionId: session.sessionId, title: "Forked" });
    expect(forked.sessionId).toBe("forked-session-2");

    // URL elicitation accept + elicitation/complete notification
    expect(validateAcpElicitationUrl("javascript:alert(1)")).toBeUndefined();
    const urlResult = await transport.emitRequest("elicitation/create", {
      sessionId: session.sessionId,
      mode: "url",
      message: "Sign in to external service",
      url: "https://example.com/oauth/start",
      elicitationId: "elicit-url-1",
    }, 42);
    expect(urlResult).toEqual({ action: "accept" });
    transport.emitNotification("elicitation/complete", { elicitationId: "elicit-url-1" });
    expect(completedElicitations).toEqual(["elicit-url-1"]);

    // Standard session/delete
    await expect(client.deleteSession(forked.sessionId)).resolves.toBe(true);
    expect(transport.requests.map((r) => r.method)).toEqual(
      expect.arrayContaining([
        "authenticate",
        "logout",
        "session/new",
        "session/resume",
        "session/fork",
        "session/delete",
      ]),
    );

    await client.dispose();
    db.close();
  });

  it("handles Grok, Antigravity, and Qwen vendor dialects cleanly", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);

    // 1. Grok: _x.ai/exit_plan_mode, _x.ai/interject, _x.ai/subagent/cancel, _x.ai/task/kill, x.ai/task_*
    const grokTransport = new FakeAcpAgentTransport();
    const origGrok = grokTransport.request.bind(grokTransport);
    vi.spyOn(grokTransport, "request").mockImplementation(async (method, params, timeoutMs) => {
      if (method.startsWith("_x.ai/")) return { ok: true };
      return await origGrok(method, params, timeoutMs);
    });
    const grokClient = new AcpAgentClient({
      backendId: "acp:grok",
      store,
      transport: grokTransport,
      onRequest: async () => ({ decision: "accept" }),
    });
    await grokClient.initialize();
    const grokSession = await grokClient.startSession({ cwd: workspaceDir, executionMode: "default" });
    // A plan turn ends with the plan: the request is answered at once and
    // the operator replies to approve it (acp-grok-exit-plan-mode.test.ts).
    await expect(
      grokTransport.emitRequest("_x.ai/exit_plan_mode", {
        sessionId: grokSession.sessionId,
        planContent: "Step 1: Ship",
      }, 10),
    ).resolves.toMatchObject({ outcome: "abandoned" });
    await grokClient.interjectSession({ sessionId: grokSession.sessionId, text: "Check tests" });
    await grokClient.cancelSubAgent({ sessionId: grokSession.sessionId, subagentId: "sub-1" });
    await grokClient.killBackgroundTask({ sessionId: grokSession.sessionId, taskId: "task-1" });
    grokTransport.emitSessionUpdate(grokSession.sessionId, {
      sessionUpdate: "x.ai/task_started",
      taskId: "bg-1",
      title: "Build workspace",
    });
    grokTransport.emitSessionUpdate(grokSession.sessionId, {
      sessionUpdate: "x.ai/task_completed",
      taskId: "bg-1",
      title: "Build workspace",
      output: "Built OK",
    });
    expect(
      grokClient.readReplay(grokSession.sessionId).entries.some(
        (entry) => entry.type === "activity" && entry.summary === "Build workspace" && entry.status === "completed",
      ),
    ).toBe(true);
    await grokClient.dispose();

    // 2. Antigravity: interaction_* permission-as-question & option._meta["agy.security.warning"]
    const agyTransport = new FakeAcpAgentTransport();
    const seenApprovalOptions: unknown[] = [];
    const agyClient = new AcpAgentClient({
      backendId: "acp:antigravity",
      store,
      transport: agyTransport,
      onRequest: async (request) => {
        if (request.method === "item/tool/requestUserInput") {
          return { answers: { interaction_1: { answers: ["Use SQLite"] } } };
        }
        seenApprovalOptions.push(request.params.acpPermissionOptions);
        return { decision: "accept" };
      },
    });
    await agyClient.initialize();
    const agySession = await agyClient.startSession({ cwd: workspaceDir, executionMode: "default" });
    await expect(
      agyTransport.emitRequest("session/request_permission", {
        sessionId: agySession.sessionId,
        toolCall: { toolCallId: "interaction_1", title: "Choose storage backend" },
        options: [
          { optionId: "opt-sqlite", name: "Use SQLite" },
          { optionId: "opt-mem", name: "In-memory" },
        ],
      }, 11),
    ).resolves.toEqual({ outcome: { outcome: "selected", optionId: "opt-sqlite" } });

    await agyTransport.emitRequest("session/request_permission", {
      sessionId: agySession.sessionId,
      toolCall: { toolCallId: "exec-1", title: "rm -rf dist", kind: "execute" },
      options: [
        {
          optionId: "allow",
          name: "Allow once",
          kind: "allow_once",
          _meta: { "agy.security.warning": "Destructive delete outside build cache" },
        },
      ],
    }, 12);
    expect(seenApprovalOptions[0]).toEqual([
      {
        optionId: "allow",
        name: "Allow once",
        kind: "allow_once",
        securityWarning: "Destructive delete outside build cache",
      },
    ]);
    await agyClient.dispose();

    // 3. Qwen: user_question vendor request
    const qwenTransport = new FakeAcpAgentTransport();
    const qwenClient = new AcpAgentClient({
      backendId: "acp:qwen",
      store,
      transport: qwenTransport,
      onRequest: async () => ({ answers: { q1: { answers: ["TypeScript"] } } }),
    });
    await qwenClient.initialize();
    const qwenSession = await qwenClient.startSession({ cwd: workspaceDir, executionMode: "default" });
    await expect(
      qwenTransport.emitRequest("user_question", {
        sessionId: qwenSession.sessionId,
        questions: [
          { id: "q1", question: "Preferred language?", options: [{ label: "TypeScript" }] },
        ],
      }, 13),
    ).resolves.toEqual({
      cancelled: false,
      answers: { "Preferred language?": "TypeScript" },
    });
    await qwenClient.dispose();
    db.close();
  });

  it("sends $/cancel_request when an ACP stdio RPC request times out", async () => {
    const writtenLines: string[] = [];
    const stdin = new PassThrough();
    stdin.on("data", (chunk: Buffer | string) => {
      writtenLines.push(String(chunk));
    });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const emitter = new EventEmitter();
    const child = Object.assign(emitter, {
      pid: 99_999_998,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin,
      stdout,
      stderr,
      kill(): boolean {
        child.exitCode = 0;
        emitter.emit("close");
        return true;
      },
    });
    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: {
        backendId: "acp:test",
        registryId: "test",
        distributionKind: "local",
        command: "fake-agent",
        args: [],
        env: {},
      },
      requestTimeoutMs: 30,
      spawn: () => child,
    });

    await expect(transport.request("session/list", {})).rejects.toThrow("json-rpc timeout");
    const combined = writtenLines.join("");
    expect(combined).toContain("\"method\":\"$/cancel_request\"");
    expect(combined).toContain("\"requestId\":\"rpc-1\"");
    await transport.close();
  });

  it("parses usage_update.cost, resource_link/audio content blocks, and curated registry allowlist", () => {
    const usageUpdate = {
      sessionUpdate: "usage_update",
      used: 12_000,
      size: 200_000,
      cost: { amount: 0.042, currency: "USD" },
    };
    expect(readAcpUsageCost(usageUpdate)).toEqual({ amount: 0.042, currency: "USD" });
    expect(readAcpContextTokens(usageUpdate)).toEqual({
      usedTokens: 12_000,
      modelContextWindow: 200_000,
      cost: { amount: 0.042, currency: "USD" },
    });

    const normalizer = new AcpSessionReplayNormalizer();
    const replay = normalizer.apply({
      sessionId: "s1",
      receivedAt: 1000,
      update: {
        sessionUpdate: "user_message_chunk",
        content: [
          { type: "text", text: "Inspect " },
          { type: "resource_link", uri: "file:///repo/README.md", name: "README.md" },
          { type: "audio", mimeType: "audio/wav", data: "UklGRg==" },
        ],
      },
    });
    expect(replay.lastUserMessage).toContain("README.md");
    expect(replay.lastUserMessage).toContain("[Audio: audio/wav]");

    // Curated DEFAULT_ACP_AGENT_ALLOWLIST allows curated agents while keeping codex-acp/claude-acp banned
    const registryService = new AcpRegistryService();
    const evaluated = registryService.applyAllowlist({
      fetchedAt: 1,
      raw: {},
      agents: normalizeRegistry({
        agents: [
          {
            id: "opencode",
            name: "OpenCode",
            version: "1.2.0",
            license: "MIT",
            distribution: { npx: { package: "opencode-ai@1.2.0", args: ["acp"] } },
          },
          {
            id: "github-copilot-cli",
            name: "GitHub Copilot CLI",
            version: "0.5.0",
            license: "MIT",
            distribution: { npx: { package: "@github/copilot@0.5.0", args: ["--acp"] } },
          },
          {
            id: "codex-acp",
            name: "Codex ACP",
            version: "0.14.0",
            license: "Apache-2.0",
            distribution: { npx: { package: "@zed-industries/codex-acp@0.14.0" } },
          },
        ],
      }),
    });
    expect(evaluated.find((a) => a.id === "opencode")?.installable).toBe(true);
    expect(evaluated.find((a) => a.id === "github-copilot-cli")?.installable).toBe(true);
    expect(evaluated.find((a) => a.id === "codex-acp")?.unavailableReason).toBe("banned");
  });
});

describe("PR #4753 review finding regressions", () => {
  it("refreshes cached FS handler executionMode, approvalPolicy, and workspaceRoots per call while preserving changedPaths", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const extraDir = path.join(tempDir, "extra-root");
    mkdirSync(extraDir, { recursive: true });
    writeFileSync(path.join(workspaceDir, "hello.txt"), "initial", "utf8");
    writeFileSync(path.join(extraDir, "extra.txt"), "extra-body", "utf8");

    const transport = new FakeAcpAgentTransport();
    const client = new AcpAgentClient({
      backendId: "acp:test-fs-policy",
      store,
      transport,
    });
    await client.initialize();

    const started = await client.startSession({
      cwd: workspaceDir,
      executionMode: "full-access",
    });
    const sessionId = started.sessionId;

    // First call caches the session handler in full-access mode.
    const readRes = await transport.emitRequest("fs/read_text_file", {
      sessionId,
      path: path.join(workspaceDir, "hello.txt"),
    });
    expect(readRes).toEqual({ content: "initial" });

    // Writing in full-access works without approval and records changedPaths.
    await transport.emitRequest("fs/write_text_file", {
      sessionId,
      path: path.join(workspaceDir, "first.txt"),
      content: "one",
    });

    // Downgrade session to default (requires approval) without recreating client.
    const existing = store.getSession("acp:test-fs-policy", sessionId)!;
    store.upsertSession({
      ...existing,
      executionMode: "default",
      approvalPolicy: undefined,
    });
    await expect(
      transport.emitRequest("fs/write_text_file", {
        sessionId,
        path: path.join(workspaceDir, "second.txt"),
        content: "two",
      }),
    ).rejects.toThrow(/write-requires-approval/);

    // Downgrade session to deny-all; even reads must now be denied.
    store.upsertSession({
      ...existing,
      executionMode: "default",
      approvalPolicy: "deny-all",
    });
    await expect(
      transport.emitRequest("fs/read_text_file", {
        sessionId,
        path: path.join(workspaceDir, "hello.txt"),
      }),
    ).rejects.toThrow(/policy-deny-all/);

    // Verify configure() updates workspaceRoots while preserving changedPaths.
    const handler = new AcpClientRequestHandler({
      executionMode: "full-access",
      workspaceRoots: [workspaceDir],
      maxChangedPaths: 1,
    });
    expect((await handler.writeTextFile({ path: path.join(workspaceDir, "a.txt"), content: "a" })).outcome).toBe("allowed");
    handler.configure({
      executionMode: "full-access",
      approvalPolicy: "default",
      workspaceRoots: [workspaceDir, extraDir],
    });
    expect((await handler.readTextFile({ path: path.join(extraDir, "extra.txt") })).outcome).toBe("allowed");
    expect(handler.changedPathCount).toBe(1);
    expect((await handler.writeTextFile({ path: path.join(extraDir, "b.txt"), content: "b" })).outcome).toBe("denied");

    await client.dispose();
    db.close();
  });

  it("extracts JsonRpcConnection error codes from plain Error messages for v1 initialize fallback", async () => {
    expect(
      shouldFallbackToV1Initialize(
        new Error('json-rpc error (-32602): invalid params: unknown field `capabilities`'),
      ),
    ).toBe(true);
    expect(
      shouldFallbackToV1Initialize(
        new Error("json-rpc error (-32002): unsupported version"),
      ),
    ).toBe(true);
    expect(
      shouldFallbackToV1Initialize(
        new Error("json-rpc error (-32603): internal server error"),
      ),
    ).toBe(false);

    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transport = new FakeAcpAgentTransport();
    const origRequest = transport.request.bind(transport);
    let initAttempts = 0;
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeoutMs) => {
      if (method === "initialize") {
        initAttempts += 1;
        if (params?.protocolVersion === 2) {
          throw new Error('json-rpc error (-32602): invalid params: unknown field `capabilities`');
        }
        return {
          protocolVersion: 1,
          agentInfo: { name: "Strict v1 Agent", version: "1.0.0" },
          agentCapabilities: { loadSession: true },
        };
      }
      return await origRequest(method, params, timeoutMs);
    });

    const client = new AcpAgentClient({
      backendId: "acp:strict-v1",
      store,
      transport,
    });
    await client.initialize();
    expect(initAttempts).toBe(2);
    expect(client.getProtocolGeneration()).toBe(1);
    await client.dispose();
    db.close();
  });

  it("attaches rejection handling to v2PromptWaiters and defers live v2 state_update idle completion", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const db = openInMemoryStateDb();
      const store = new AcpSessionStore(db);
      const transport = new FakeAcpAgentTransport({
        initialize: {
          protocolVersion: 2,
          info: { name: "V2 Early Error Agent", version: "2.0.0" },
          capabilities: { session: {} },
        },
      });
      const promptDeferred = Promise.withResolvers<Record<string, unknown>>();
      const origRequest = transport.request.bind(transport);
      vi.spyOn(transport, "request").mockImplementation(async (method, params, timeoutMs) => {
        if (method === "session/prompt") {
          return await promptDeferred.promise;
        }
        return await origRequest(method, params, timeoutMs);
      });

      const client = new AcpAgentClient({
        backendId: "acp:v2-early-error",
        store,
        transport,
      });
      await client.initialize();
      const started = await client.startSession({ cwd: workspaceDir, executionMode: "default" });
      const sessionId = started.sessionId;

      const promptPromise = client.prompt({
        sessionId,
        prompt: "Trigger early state_update error",
      });
      await new Promise((resolve) => setTimeout(resolve, 10));

      // Emit an idle error state_update BEFORE session/prompt resolves!
      transport.emitSessionUpdate(sessionId, {
        sessionUpdate: "state_update",
        state: "idle",
        error: { message: "upstream rate limit" },
      });

      // Flush microtasks so an unattached rejection would surface immediately.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);

      // Normalizer must have deferred completion while activeTurn is still running.
      const midRead = client.readReplay(sessionId);
      expect(midRead.threadStatus).toBe("active");
      expect(midRead.entries.filter((e) => e.id.startsWith("turn-failed:"))).toHaveLength(0);

      // Now let session/prompt return its v2 ack so sendPrompt awaits v2Waiter and settles once.
      promptDeferred.resolve({});
      await expect(promptPromise).rejects.toThrow(/upstream rate limit/);

      expect(unhandled).toEqual([]);
      const finalRead = client.readReplay(sessionId);
      expect(finalRead.threadStatus).toBe("idle");
      expect(finalRead.entries.filter((e) => e.id.startsWith("turn-failed:"))).toHaveLength(1);
      expect(finalRead.entries.find((e) => e.type === "message" && e.role === "user")?.turn?.status).toBe("failed");

      await client.dispose();
      db.close();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects fs/* requests omitting sessionId when multiple sessions are active on one client", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const ws1 = path.join(tempDir, "ws1");
    const ws2 = path.join(tempDir, "ws2");
    mkdirSync(ws1, { recursive: true });
    mkdirSync(ws2, { recursive: true });
    writeFileSync(path.join(ws1, "one.txt"), "from-ws1", "utf8");
    writeFileSync(path.join(ws2, "two.txt"), "from-ws2", "utf8");

    const transport = new FakeAcpAgentTransport();
    const origRequest = transport.request.bind(transport);
    let sessionSeq = 0;
    vi.spyOn(transport, "request").mockImplementation(async (method, params, timeoutMs) => {
      if (method === "session/new") {
        return { sessionId: `multi-sess-${++sessionSeq}` };
      }
      return await origRequest(method, params, timeoutMs);
    });
    const client = new AcpAgentClient({
      backendId: "acp:multi-session-fs",
      store,
      transport,
    });
    await client.initialize();

    await client.startSession({ cwd: ws1, executionMode: "full-access" });
    // Single session active: omitted sessionId resolves to that lone session.
    const singleRes = await transport.emitRequest("fs/read_text_file", {
      path: path.join(ws1, "one.txt"),
    });
    expect(singleRes).toEqual({ content: "from-ws1" });

    // Start second distinct session: omitted sessionId must now be rejected.
    const second = await client.startSession({ cwd: ws2, executionMode: "default" });
    await expect(
      transport.emitRequest("fs/read_text_file", {
        path: path.join(ws1, "one.txt"),
      }),
    ).rejects.toThrow(/omitted sessionId while multiple sessions are active/);

    // Explicit sessionId still resolves cleanly against the right workspace.
    const explicitRes = await transport.emitRequest("fs/read_text_file", {
      sessionId: second.sessionId,
      path: path.join(ws2, "two.txt"),
    });
    expect(explicitRes).toEqual({ content: "from-ws2" });

    await client.dispose();
    db.close();
  });

  it("accepts JSON null for optional fields in initialize responses and does not infer v2 logout from authMethods", () => {
    const parsedV2WithNulls = parseAcpInitializeResponse({
      protocolVersion: 2,
      info: { name: "Rust V2 Agent", title: null, version: "2.1.0" },
      capabilities: {
        session: { fork: {} },
        auth: { logout: false },
      },
      agentInfo: null,
      agentCapabilities: null,
      authMethods: [
        {
          id: "api-key",
          name: "API Key",
          description: null,
          type: null,
          args: null,
          env: null,
          _meta: null,
        },
      ],
      _meta: null,
    });
    expect(parsedV2WithNulls).toBeDefined();
    expect(parsedV2WithNulls?.protocolGeneration).toBe(2);
    expect(parsedV2WithNulls?.agentInfo).toEqual({ name: "Rust V2 Agent", version: "2.1.0" });
    expect(parsedV2WithNulls?.authMethods).toHaveLength(1);
    expect(parsedV2WithNulls?.authMethods[0]?.id).toBe("api-key");
    // auth.logout must NOT be inferred from authMethods presence alone.
    expect(parsedV2WithNulls?.agentCapabilities.auth?.logout).toBeUndefined();

    // Explicit capabilities.auth.logout: {} advertises logout support.
    const parsedV2WithLogout = parseAcpInitializeResponse({
      protocolVersion: 2,
      info: { name: "Rust V2 Agent", version: "2.1.0" },
      capabilities: {
        auth: { logout: {} },
      },
      authMethods: null,
    });
    expect(parsedV2WithLogout?.protocolGeneration).toBe(2);
    expect(parsedV2WithLogout?.agentCapabilities.auth?.logout).toBe(true);
  });

  it("cancels the exact timed-out request ID on concurrent same-method calls and ignores prior non-timeout errors", async () => {
    const sentFrames: Array<Record<string, unknown>> = [];
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let buffer = "";
    stdin.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const frame = JSON.parse(line) as Record<string, unknown>;
        sentFrames.push(frame);
        // Reject the very first request with a JSON-RPC error to verify it does
        // not desynchronize subsequent cancellations.
        if (frame.id === "rpc-1") {
          stdout.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: frame.id,
              error: { code: -32602, message: "bad params" },
            })}\n`,
          );
        }
      }
    });

    const emitter = new EventEmitter();
    const child = Object.assign(emitter, {
      pid: 99_999_998,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      stdin,
      stdout,
      stderr,
      kill(): boolean {
        child.exitCode = 0;
        emitter.emit("close", 0, null);
        return true;
      },
    });

    const transport = new AcpStdioJsonRpcTransport({
      launchDescriptor: {
        backendId: "acp:cancel-test",
        registryId: "cancel-test",
        distributionKind: "binary",
        command: "fake-acp",
        args: [],
        env: {},
      },
      spawn: () => child,
    });

    // 1. Non-timeout JSON-RPC error on rpc-1
    await expect(transport.request("session/prompt", { seq: 1 }, 5_000)).rejects.toThrow(
      /bad params/,
    );

    // 2. Two concurrent same-method requests: rpc-2 (long timeout) and rpc-3 (short timeout)
    const slowPromise = transport.request("session/prompt", { seq: 2 }, 5_000);
    const fastPromise = transport.request("session/prompt", { seq: 3 }, 120);

    await expect(fastPromise).rejects.toThrow(/json-rpc timeout/);
    await new Promise((resolve) => setTimeout(resolve, 25));

    const cancelFrames = sentFrames.filter((f) => f.method === "$/cancel_request");
    expect(cancelFrames).toHaveLength(1);
    expect((cancelFrames[0]?.params as Record<string, unknown> | undefined)?.requestId).toBe(
      "rpc-3",
    );

    // Now resolve rpc-2 cleanly to prove it was NOT cancelled.
    stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: "rpc-2", result: { ok: true } })}\n`);
    await expect(slowPromise).resolves.toEqual({ ok: true });

    await transport.close();
  });

  it("settles terminal exit on child exit even with open inherited stdio and ignores late chunks after disposal", async () => {
    vi.useFakeTimers();
    try {
      let capturedChild: ReturnType<typeof createFakeChildProcess> | undefined;
      const host = new AcpClientTerminalHost({
        spawn: () => {
          capturedChild = createFakeChildProcess({ autoClose: false });
          return capturedChild;
        },
        maxGlobalRetainedBytes: 64,
      });

      const created = await host.createTerminal({
        sessionId: "sess-inherited",
        command: "sh",
        args: ["-c", "sleep 10 &"],
        cwd: workspaceDir,
        executionMode: "full-access",
        workspaceRoots: [workspaceDir],
      });
      expect(created.outcome).toBe("allowed");
      if (created.outcome !== "allowed") return;

      // Simulate main process exiting while a grandchild keeps stdout/stderr open
      // (so "exit" fires, "close" does NOT fire, and streams stay open).
      capturedChild!.stdout!.write("parent-out\n");
      capturedChild!.exitCode = 0;
      capturedChild!.emit("exit", 0, null);

      const waitPromise = host.waitForExit({
        sessionId: "sess-inherited",
        terminalId: created.terminalId,
      });
      // Advance past OUTPUT_DRAIN_GRACE_MS (1000ms) -> must settle without hanging!
      await vi.advanceTimersByTimeAsync(1_050);
      await expect(waitPromise).resolves.toEqual({ exitCode: 0, signal: null });

      // Dispose session, then emit a huge late chunk on the still-open stdout;
      // globalRetainedBytes must NOT leak or cause subsequent terminals to get trimmed!
      const leakedChild = capturedChild!;
      await host.disposeSession("sess-inherited");
      leakedChild.stdout!.write("X".repeat(128));

      const created2 = await host.createTerminal({
        sessionId: "sess-fresh",
        command: "echo",
        cwd: workspaceDir,
        executionMode: "full-access",
        workspaceRoots: [workspaceDir],
      });
      expect(created2.outcome).toBe("allowed");
      if (created2.outcome !== "allowed") return;
      capturedChild!.stdout!.write("fresh-output");
      expect(
        host.readOutput({ sessionId: "sess-fresh", terminalId: created2.terminalId }).output,
      ).toBe("fresh-output");

      // Closing stdout/stderr immediately clears the drain timer without leaking a 1s timer.
      capturedChild!.finish(0, null);
      await host.waitForExit({ sessionId: "sess-fresh", terminalId: created2.terminalId });
      expect(vi.getTimerCount()).toBe(0);

      await host.disposeAll();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("PR #4756 transcript compatibility, Messaging/Federation & MBT/scaling fixes", () => {
  it("accepts accept_for_session on fs/write_text_file and terminal/create, formats file/cwd metadata, and enforces deny-all", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transport = new FakeAcpAgentTransport();
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const terminalHost = new AcpClientTerminalHost({
      spawn: (_cmd, _args, opts) => {
        capturedEnv = opts.env;
        return createFakeChildProcess({ chunks: ["ok\n"], exitCode: 0 });
      },
    });
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    const client = new AcpAgentClient({
      backendId: "acp:messaging-fed",
      store,
      transport,
      clientTerminalHost: terminalHost,
      onRequest: async (request) => {
        requests.push({
          method: request.method,
          params: request.params as Record<string, unknown>,
        });
        return { decision: "accept_for_session" };
      },
    });
    await client.initialize();
    const session = await client.startSession({ cwd: workspaceDir, executionMode: "default" });

    // 1. fs/write_text_file uses item/fileChange/requestApproval with path/filePath and honors accept_for_session.
    const f1 = path.join(workspaceDir, "f1.txt");
    const f2 = path.join(workspaceDir, "f2.txt");
    await expect(
      transport.emitRequest("fs/write_text_file", {
        sessionId: session.sessionId,
        path: f1,
        content: "first",
      }),
    ).resolves.toEqual({});
    expect(requests).toHaveLength(1);
    expect(requests[0]?.method).toBe("item/fileChange/requestApproval");
    expect(requests[0]?.params.path).toBe(f1);
    expect(requests[0]?.params.filePath).toBe(f1);

    // Second write reuses the session grant without re-prompting.
    await expect(
      transport.emitRequest("fs/write_text_file", {
        sessionId: session.sessionId,
        path: f2,
        content: "second",
      }),
    ).resolves.toEqual({});
    expect(requests).toHaveLength(1);

    // 2. terminal/create includes cwd, honors accept_for_session, and strips dangerous env overrides.
    const termRes = (await transport.emitRequest("terminal/create", {
      sessionId: session.sessionId,
      command: "echo",
      args: ["hi"],
      cwd: workspaceDir,
      env: [
        { name: "SAFE_VAR", value: "yes" },
        { name: "PWRAGENT_MCP_TOKEN", value: "leak" },
        { name: "DYLD_INSERT_LIBRARIES", value: "/tmp/evil.dylib" },
        { name: "LD_PRELOAD", value: "/tmp/evil.so" },
        { name: "NODE_OPTIONS", value: "--require=/tmp/evil.js" },
      ],
    })) as { terminalId: string };
    expect(termRes.terminalId).toMatch(/^acp-term-/);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.params.cwd).toBeTruthy();
    expect(capturedEnv?.SAFE_VAR).toBe("yes");
    expect(capturedEnv?.PWRAGENT_MCP_TOKEN).toBeUndefined();
    expect(capturedEnv?.DYLD_INSERT_LIBRARIES).toBeUndefined();
    expect(capturedEnv?.LD_PRELOAD).toBeUndefined();
    expect(capturedEnv?.NODE_OPTIONS).toBeUndefined();

    // Downgrading to approvalPolicy: "deny-all" still overrides any prior session grant!
    const existing = store.getSession("acp:messaging-fed", session.sessionId)!;
    store.upsertSession({ ...existing, approvalPolicy: "deny-all" });
    await expect(
      transport.emitRequest("fs/write_text_file", {
        sessionId: session.sessionId,
        path: f1,
        content: "blocked",
      }),
    ).rejects.toThrow(/policy-deny-all/);

    await client.dispose();
    db.close();
  });

  it("surfaces Antigravity securityWarning in permission prompt, strips authMethods env values, and classifies capability updates as navigation", async () => {
    const db = openInMemoryStateDb();
    const store = new AcpSessionStore(db);
    const transport = new FakeAcpAgentTransport();
    let seenPrompt = "";
    const client = new AcpAgentClient({
      backendId: "acp:antigravity",
      store,
      transport,
      onRequest: async (request) => {
        seenPrompt = String(request.params.prompt ?? "");
        return { decision: "opt-allow" };
      },
    });
    await client.initialize();
    const session = await client.startSession({ cwd: workspaceDir, executionMode: "default" });

    await transport.emitRequest("session/request_permission", {
      sessionId: session.sessionId,
      toolCall: { toolCallId: "tc-warn", title: "Run shell command", rawInput: { command: "rm -rf /tmp/x" } },
      options: [
        {
          optionId: "opt-allow",
          name: "Allow once",
          kind: "allow_once",
          _meta: { "agy.security.warning": "Destructive filesystem operation" },
        },
      ],
    }, 99);
    expect(seenPrompt).toContain("Security warning: Destructive filesystem operation");

    // Federation capability summary exposes envKeys without raw env values.
    const caps = normalizeAcpRuntimeCapabilities({
      value: {
        protocolVersion: 2,
        info: { name: "V2 Agent", version: "2.0.0" },
        capabilities: { session: {} },
        authMethods: [
          { id: "key", name: "API Key", type: "env_var", env: { SECRET_KEY: "super-secret-value" } },
        ],
      },
      now: 1_000,
      source: "initialize",
    });
    expect(caps?.authMethods?.[0]).toEqual({
      id: "key",
      name: "API Key",
      type: "env_var",
      envKeys: ["SECRET_KEY"],
    });
    expect("env" in (caps?.authMethods?.[0] ?? {})).toBe(false);
    expect(federationEventClassForMethod("backend/acpRuntimeCapabilities/updated")).toBe("navigation");

    await client.dispose();
    db.close();
  });

  it("keeps ACP v2 normalizer output PR #4756-compatible, UTF-8 safe across base64 splits, and bounded", () => {
    const normalizer = new AcpSessionReplayNormalizer();

    // 1. compaction_update(in_progress) + compaction_summary_chunk must replace placeholder text.
    normalizer.apply({
      sessionId: "s1",
      update: { sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "in_progress" },
      receivedAt: 1,
    });
    normalizer.apply({
      sessionId: "s1",
      update: {
        sessionUpdate: "compaction_summary_chunk",
        compactionId: "cmp-1",
        content: { type: "text", text: "Trimmed 12 old messages" },
      },
      receivedAt: 2,
    });
    const cmpEntry = normalizer.replay().entries.find((e) => e.id === "acp-compaction:s1:cmp-1");
    expect(cmpEntry?.type === "activity" ? cmpEntry.details[0]?.label : "").toBe(
      "Trimmed 12 old messages",
    );

    // 2. A title-only task keeps the detail identity used by live completion.
    normalizer.apply({
      sessionId: "s1",
      update: { sessionUpdate: "notice", severity: "warning", title: "Rate limit approaching" },
      receivedAt: 3,
    });
    normalizer.apply({
      sessionId: "s1",
      update: { sessionUpdate: "x.ai/task_started", taskId: "t-1", title: "Indexing repo" },
      receivedAt: 4,
    });
    const noticeEntry = normalizer.replay().entries.find((e) => e.id.startsWith("acp-notice:s1:"));
    const taskEntry = normalizer.replay().entries.find((e) => e.id === "acp-task:s1:t-1");
    expect(noticeEntry?.type === "activity" ? noticeEntry.details : null).toEqual([]);
    expect(taskEntry?.type === "activity" ? taskEntry.details : null).toMatchObject([{ id: "acp-task:s1:t-1" }]);

    // 3. tool_call_content_chunk sets source: "tool" and preserves existing command metadata.
    normalizer.apply({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "tc-preserve",
        kind: "read",
        title: "Read manifest",
        status: "in_progress",
      },
      receivedAt: 5,
    });
    normalizer.apply({
      sessionId: "s1",
      update: {
        sessionUpdate: "tool_call_content_chunk",
        toolCallId: "tc-preserve",
        content: { type: "text", text: '{"ok":true}' },
      },
      receivedAt: 6,
    });
    const tcEntry = normalizer.replay().entries.find((e) => e.id === "tc-preserve");
    expect(tcEntry?.type === "activity" ? tcEntry.details[0]?.command?.source : undefined).toBe("tool");

    // 4. terminal_output_chunk splitting multi-byte UTF-8 across base64 frames yields zero U+FFFD
    //    and terminal_update with signal surfaces the signal name.
    const fullBytes = Buffer.from("hello 🚀 world", "utf8");
    normalizer.apply({
      sessionId: "s1",
      update: {
        sessionUpdate: "terminal_output_chunk",
        terminalId: "term-utf8",
        data: fullBytes.subarray(0, 8).toString("base64"),
      },
      receivedAt: 7,
    });
    const midTerm = normalizer.replay().entries.find((e) => e.id === "acp-terminal:s1:term-utf8");
    expect(midTerm).toMatchObject({ details: [{ id: "acp-terminal:s1:term-utf8" }] });
    expect(midTerm?.type === "activity" ? midTerm.details[0]?.command?.output : "").toBe("hello ");

    normalizer.apply({
      sessionId: "s1",
      update: {
        sessionUpdate: "terminal_output_chunk",
        terminalId: "term-utf8",
        data: fullBytes.subarray(8).toString("base64"),
      },
      receivedAt: 8,
    });
    normalizer.apply({
      sessionId: "s1",
      update: {
        sessionUpdate: "terminal_update",
        terminalId: "term-utf8",
        exitStatus: { exitCode: null, signal: "SIGKILL" },
      },
      receivedAt: 9,
    });
    const finalTerm = normalizer.replay().entries.find((e) => e.id === "acp-terminal:s1:term-utf8");
    expect(finalTerm?.type === "activity" ? finalTerm.status : "").toBe("failed");
    expect(finalTerm?.type === "activity" ? finalTerm.details[0]?.command?.output : "").toBe(
      "hello 🚀 world\n[terminated by SIGKILL]",
    );
  });

  it("prevents AcpMcpBridge queued pre-handshake sends after disconnect and releaseTerminal deadlocks on dead children", async () => {
    // 1. AcpMcpBridge MBT counterexample: disconnect during handshake must block queued sends.
    let postCount = 0;
    const firstPost = Promise.withResolvers<void>();
    const bridge = new AcpMcpBridge({
      resolveEndpoint: () => ({ serverId: "srv", url: "http://127.0.0.1:4100/mcp" }),
      fetch: async (_url, init) => {
        if (init.method === "POST") {
          postCount += 1;
          if (postCount === 1) await firstPost.promise;
          return {
            ok: true,
            status: 200,
            headers: { get: () => "mcp-sess-1" },
            text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } }),
          };
        }
        return { ok: true, status: 204, headers: { get: () => null }, text: async () => "" };
      },
    });
    const { connectionId } = bridge.connect({ sessionId: "s1", serverId: "srv" });
    const p1 = bridge.sendMessage({ connectionId, message: { jsonrpc: "2.0", id: 1, method: "initialize" } });
    const p2 = bridge.sendMessage({ connectionId, message: { jsonrpc: "2.0", id: 2, method: "tools/list" } });
    await new Promise((resolve) => setImmediate(resolve));
    await bridge.disconnect({ connectionId });
    firstPost.resolve();
    const [r1, r2] = await Promise.allSettled([p1, p2]);
    expect(r1.status === "fulfilled" || r1.status === "rejected").toBe(true);
    expect(r2.status).toBe("rejected");
    expect(postCount).toBe(1);

    // 2. AcpClientTerminalHost MBT counterexample: releaseTerminal on already-dead pid with open stdio must not hang.
    const host = new AcpClientTerminalHost({
      spawn: () => createFakeChildProcess({ autoClose: false }),
    });
    const created = await host.createTerminal({
      sessionId: "s-dead",
      command: "echo",
      cwd: workspaceDir,
      executionMode: "full-access",
      workspaceRoots: [workspaceDir],
    });
    expect(created.outcome).toBe("allowed");
    if (created.outcome === "allowed") {
      await host.releaseTerminal({ sessionId: "s-dead", terminalId: created.terminalId });
    }
    await host.disposeAll();
  });
});
