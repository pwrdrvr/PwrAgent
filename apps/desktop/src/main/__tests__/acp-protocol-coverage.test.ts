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
  validateAcpElicitationUrl,
} from "../acp/acp-protocol-schemas";
import { AcpRegistryService, normalizeRegistry } from "../acp/acp-registry-service";
import { readAcpContextTokens, readAcpUsageCost } from "../acp/acp-live-notifications";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
import { AcpStdioJsonRpcTransport } from "../acp/acp-stdio-transport";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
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
} = {}): AcpClientTerminalChildProcess & { finish: (code?: number | null, signal?: NodeJS.Signals | null) => void } {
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
    await expect(
      grokTransport.emitRequest("_x.ai/exit_plan_mode", {
        sessionId: grokSession.sessionId,
        plan: "Step 1: Ship",
      }, 10),
    ).resolves.toEqual({ outcome: "accepted", approved: true });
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
