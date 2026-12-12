import { describe, expect, it } from "vitest";
import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import {
  CodexAppServerClient,
  DEFAULT_CODEX_OPT_OUT_NOTIFICATION_METHODS,
  type CodexClientOptions,
} from "../codex-app-server/client";
import type { CodexClientHost, CodexClientTransport } from "../codex-app-server/host";

type RecordedRequest = {
  id: string | number;
  method: string;
  params: unknown;
};

type RequestHandler = (method: string, params: unknown) => unknown | Promise<unknown>;

function createFakeCodexClient(
  handler: RequestHandler,
  options: CodexClientOptions = {},
): {
  client: CodexAppServerClient;
  requests: RecordedRequest[];
  emitServerMessage: (message: Record<string, unknown>) => void;
} {
  const requests: RecordedRequest[] = [];
  let messageHandler: ((message: string) => void) | undefined;
  let closeHandler: ((error?: Error) => void) | undefined;

  const transport: CodexClientTransport = {
    async connect() {
      return undefined;
    },
    setMessageHandler(listener) {
      messageHandler = listener;
    },
    setCloseHandler(listener) {
      closeHandler = listener;
    },
    send(raw) {
      const message = JSON.parse(raw) as {
        id?: string | number;
        method?: string;
        params?: unknown;
      };
      if (typeof message.method === "string" && message.id !== undefined) {
        const record: RecordedRequest = {
          id: message.id,
          method: message.method,
          params: message.params,
        };
        requests.push(record);
        queueMicrotask(async () => {
          try {
            if (message.method === "initialize") {
              messageHandler?.(
                JSON.stringify({
                  id: message.id,
                  result: {
                    userAgent: "codex/0.164.0",
                    codexHome: "/tmp/codex-home",
                    platformFamily: "unix",
                    platformOs: "macos",
                  },
                }),
              );
              return;
            }
            const result = await handler(message.method!, message.params);
            messageHandler?.(JSON.stringify({ id: message.id, result: result ?? {} }));
          } catch (error) {
            const err = error as { code?: number; message?: string };
            messageHandler?.(
              JSON.stringify({
                id: message.id,
                error: {
                  code: typeof err.code === "number" ? err.code : -32603,
                  message: err.message ?? String(error),
                },
              }),
            );
          }
        });
      }
    },
    async close() {
      closeHandler?.();
    },
  };

  const noopLogger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
  };

  const host: CodexClientHost = {
    createTransport: () => transport,
    clientInfo: { name: "pwragent-test", title: "PwrAgent Test" },
    logger: noopLogger,
    rpcLogger: noopLogger,
    listingDiagnostics: {
      trace: async (_stage, _fields, operation) => await operation(),
      link: () => undefined,
    },
    authState: {
      isBlocked: () => false,
      assertAvailable: () => undefined,
    },
    signInRequiredMessage: "Sign in required",
    buildShellEnvironment: (env) => ({ ...env }),
    enrichThreadDirectory: async () => ({ linkedDirectories: [] }),
    sampleAppServerProcessTree: async () => ({}),
  };

  const client = new CodexAppServerClient(options, host);
  return {
    client,
    requests,
    emitServerMessage: (message) => messageHandler?.(JSON.stringify(message)),
  };
}

describe("CodexAppServerClient PRD 02 protocol gaps", () => {
  it("sends default optOutNotificationMethods (excluding turn/diff/updated) and extensions on initialize", async () => {
    expect(DEFAULT_CODEX_OPT_OUT_NOTIFICATION_METHODS).not.toContain("turn/diff/updated");

    const { client, requests } = createFakeCodexClient(
      (method) => {
        if (method === "configRequirements/read") {
          return { requirements: null };
        }
        return {};
      },
      {
        extensions: { pwragent: { version: 2 } },
      },
    );

    await client.readConfigRequirements();
    const init = requests.find((req) => req.method === "initialize");
    expect(init?.params).toMatchObject({
      capabilities: {
        experimentalApi: true,
        optOutNotificationMethods: [...DEFAULT_CODEX_OPT_OUT_NOTIFICATION_METHODS],
        extensions: { pwragent: { version: 2 } },
      },
    });
    await client.close();
  });

  it("sends native collaborationMode, summary, granular approvalPolicy, clientUserMessageId, and skill input on turn/start", async () => {
    const { client, requests } = createFakeCodexClient((method) => {
      if (method === "thread/resume") {
        return { thread: { id: "thread-1", cwd: "/repo" } };
      }
      if (method === "turn/start") {
        return { turn: { id: "turn-42" } };
      }
      return {};
    });

    const granularPolicy = {
      granular: {
        sandbox_approval: true,
        rules: true,
        skill_approval: true,
        request_permissions: true,
        mcp_elicitations: false,
      },
    };

    const started = await client.startTurn({
      threadId: "thread-1",
      cwd: "/repo",
      model: "gpt-5.4",
      reasoningEffort: "high",
      reasoningSummary: "concise",
      approvalPolicy: granularPolicy,
      clientUserMessageId: "client-msg-99",
      collaborationMode: {
        mode: "plan",
        settings: {
          model: "gpt-5.4",
          reasoningEffort: "high",
          developerInstructions: "Focus on architecture.",
        },
      },
      input: [
        { type: "text", text: "Plan the migration" },
        { type: "skill", name: "release", path: "/repo/.agents/skills/release/SKILL.md" },
      ],
    });

    expect(started).toEqual({ threadId: "thread-1", turnId: "turn-42" });
    const turnStart = requests.find((req) => req.method === "turn/start");
    expect(turnStart?.params).toMatchObject({
      threadId: "thread-1",
      model: "gpt-5.4",
      effort: "high",
      summary: "concise",
      approvalPolicy: granularPolicy,
      clientUserMessageId: "client-msg-99",
      collaborationMode: {
        mode: "plan",
        settings: {
          model: "gpt-5.4",
          reasoning_effort: "high",
          developer_instructions: "Focus on architecture.",
        },
      },
      input: [
        { type: "text", text: "Plan the migration", text_elements: [] },
        { type: "skill", name: "release", path: "/repo/.agents/skills/release/SKILL.md" },
      ],
    });
    await client.close();
  });

  it.each([
    ["reply", "fork"], ["review", "fork"], ["reply", "new thread"], ["review", "new thread"],
  ] as const)("applies hook config for the first %s on a %s without resuming a new thread", async (action, origin) => {
    const thread = { id: "thread-fixture", cwd: "/repo" };
    const { client, requests } = createFakeCodexClient((method) => {
      if (method === "thread/fork" || method === "thread/start" || method === "thread/resume") return { thread };
      if (method === "hooks/list") {
        return { data: [{ cwd: "/repo", hooks: [{ key: "owned", enabled: false, handlerType: "command" }] }] };
      }
      if (method === "thread/unsubscribe") return { status: "notSubscribed" };
      if (method === "review/start") return { reviewThreadId: thread.id, turn: { id: "review-1" } };
      if (method === "turn/start") return { turn: { id: "turn-1" } };
      return {};
    });
    try {
      if (origin === "fork") await client.forkThread({ threadId: "source" });
      else await client.startThread({ cwd: thread.cwd });
      expect(client.hasPendingFirstTurn(thread.id)).toBe(true);
      const config = { "hooks.state": { owned: { enabled: true } } };
      if (action === "review") {
        await client.startReview({ threadId: thread.id, target: { type: "uncommittedChanges" }, config });
      } else {
        await client.startTurn({ threadId: thread.id, input: [{ type: "text", text: "Continue" }], config });
      }
      if (action === "reply") expect(client.hasPendingFirstTurn(thread.id)).toBe(false);
      const work = action === "review" ? "review/start" : "turn/start";
      const lifecycle = requests.filter(({ method }) => ["hooks/list", "thread/unsubscribe", "thread/resume", work].includes(method));
      if (origin === "fork") {
        expect(lifecycle.map(({ method }) => method)).toEqual(["hooks/list", "thread/unsubscribe", "thread/resume", work]);
        expect(lifecycle[2]?.params).toMatchObject({ threadId: thread.id, config });
      } else {
        expect(lifecycle.map(({ method }) => method)).toEqual([work]);
      }
    } finally {
      await client.close();
    }
  });

  it("keeps an ordinary turn usable if Codex cannot refresh optional checkout tools", async () => {
    const thread = { id: "stock", cwd: "/repo", status: { type: "idle" } };
    const { client, requests } = createFakeCodexClient((method) => {
      if (method === "thread/unsubscribe") throw { code: -32601, message: "Method not found" };
      if (method === "thread/resume") return { thread };
      if (method === "turn/start") return { turn: { id: "ordinary" } };
      return {};
    });
    try {
      await expect(client.startTurn({
        threadId: thread.id, input: [{ type: "text", text: "Continue" }], reloadThreadForMcpConfig: "if_supported",
      })).resolves.toMatchObject({ turnId: "ordinary" });
      expect(requests.filter(({ method }) => method === "turn/start")).toHaveLength(1);
    } finally { await client.close(); }
  });

  it.each(["unsubscribed", "notLoaded", "notSubscribed", "unsupported"])("requires unload evidence for a required MCP reload (%s)", async (release) => {
    const thread = { id: "legacy-manager", cwd: "/repo", status: { type: "idle" } };
    let unloaded = release === "notLoaded";
    let onUnsubscribe!: () => void;
    const unsubscribeRequested = new Promise<void>((resolve) => { onUnsubscribe = resolve; });
    const { client, requests, emitServerMessage } = createFakeCodexClient((method) => {
      if (method === "thread/unsubscribe") {
        if (release === "unsupported") throw { code: -32601, message: "Method not found" };
        onUnsubscribe();
        return { status: release };
      }
      if (method === "thread/resume") {
        expect(unloaded).toBe(true);
        return { thread };
      }
      if (method === "turn/start") return { turn: { id: "turn-1" } };
      return {};
    });
    try {
      const start = client.startTurn({ threadId: thread.id, input: [{ type: "text", text: "Continue" }],
        config: { mcp_servers: { placement: { enabled: true, url: "http://127.0.0.1:4000/mcp" } } },
        reloadThreadForMcpConfig: true });
      if (release === "unsupported" || release === "notSubscribed") {
        await expect(start).rejects.toThrow(/reload/i);
        expect(requests.map(({ method }) => method)).not.toContain("turn/start");
      } else {
        if (release === "unsubscribed") {
          await Promise.race([unsubscribeRequested, start]);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(requests.map(({ method }) => method)).not.toContain("thread/resume");
          unloaded = true;
          emitServerMessage({ method: "thread/closed", params: { threadId: thread.id } });
        }
        await expect(start).resolves.toMatchObject({ turnId: "turn-1" });
        expect(requests.map(({ method }) => method).filter((method) => method.startsWith("thread/") || method === "turn/start"))
          .toEqual(["thread/unsubscribe", "thread/resume", "turn/start"]);
      }
    } finally { await client.close(); }
  });

  it("supports mid-thread fork parameters and rejects mutually exclusive lastTurnId + beforeTurnId", async () => {
    const { client, requests } = createFakeCodexClient((method) => {
      if (method === "thread/fork") {
        return { thread: { id: "thread-forked", cwd: "/repo" } };
      }
      return {};
    });

    await expect(
      client.forkThread({
        threadId: "thread-1",
        lastTurnId: "turn-2",
        beforeTurnId: "turn-3",
      }),
    ).rejects.toThrow(/both lastTurnId and beforeTurnId/);

    const forked = await client.forkThread({
      threadId: "thread-1",
      beforeTurnId: "turn-3",
      modelProvider: "openai",
      deferGoalContinuation: true,
    });
    expect(forked.threadId).toBe("thread-forked");

    const forkReq = requests.find((req) => req.method === "thread/fork");
    expect(forkReq?.params).toMatchObject({
      threadId: "thread-1",
      beforeTurnId: "turn-3",
      modelProvider: "openai",
      deferGoalContinuation: true,
    });
    await client.close();
  });

  it("wires approveGuardianDeniedAction, listHooks, batchWriteConfig, readConfigRequirements, consumeRateLimitResetCredit, and thread/sample", async () => {
    const { client, requests } = createFakeCodexClient((method) => {
      switch (method) {
        case "thread/approveGuardianDeniedAction":
          return {};
        case "hooks/list":
          return {
            data: [
              {
                cwd: "/repo",
                hooks: [
                  {
                    eventName: "preToolUse",
                    handlerType: "command",
                    status: "active",
                    sourcePath: "/repo/.codex/hooks.toml",
                    displayOrder: 0,
                    matcher: "Bash",
                  },
                ],
                errors: [],
              },
            ],
          };
        case "config/batchWrite":
          return { status: "ok", version: "2", filePath: "/tmp/config.toml", overriddenMetadata: null };
        case "configRequirements/read":
          return { requirements: { allowedApprovalPolicies: ["on-request"] } };
        case "account/rateLimitResetCredit/consume":
          return { accepted: true };
        case "thread/sample":
          return { sampleId: "sample-1", text: "summary" };
        case "thread/sample/cancel":
          return {};
        default:
          return {};
      }
    });

    const guardianEvent = {
      id: "rev-1",
      turn_id: "turn-1",
      status: "denied",
      action: { type: "command", source: "shell", command: "rm -rf /tmp/x", cwd: "/repo" },
    };
    expect(await client.approveGuardianDeniedAction("thread-1", guardianEvent)).toBe(true);

    const hooks = await client.listHooks({ cwds: ["/repo"] });
    expect(hooks.supported).toBe(true);
    expect(hooks.data).toHaveLength(1);
    expect(hooks.data[0]?.hooks[0]).toMatchObject({
      eventName: "preToolUse",
      handlerType: "command",
      matcher: "Bash",
    });

    const batchRes = await client.batchWriteConfig({
      edits: [{ keyPath: "model", value: "gpt-5.4", mergeStrategy: "replace" }],
    });
    expect(batchRes.status).toBe("ok");

    const reqs = await client.readConfigRequirements();
    expect(reqs?.requirements).toMatchObject({ allowedApprovalPolicies: ["on-request"] });

    expect(
      await client.consumeRateLimitResetCredit({ idempotencyKey: "credit-key-1" }),
    ).toEqual({ accepted: true });
    expect(
      await client.sampleThread({
        threadId: "thread-1",
        expectedTurnId: "turn-1",
        prompt: "Summarize",
      }),
    ).toMatchObject({
      sampleId: "sample-1",
    });
    await client.cancelThreadSample({ threadId: "thread-1", requestId: "sample-req-1" });

    expect(requests.map((r) => r.method)).toEqual([
      "initialize",
      "thread/approveGuardianDeniedAction",
      "hooks/list",
      "config/batchWrite",
      "configRequirements/read",
      "account/rateLimitResetCredit/consume",
      "thread/sample",
      "thread/sample/cancel",
    ]);
    const cancelRequest = requests.find((r) => r.method === "thread/sample/cancel");
    expect(cancelRequest?.params).toEqual({ requestId: "sample-req-1" });
    await client.close();
  });

  it("cleans background terminals before unsubscribing idle threads and ignores unsupported clean RPC", async () => {
    let now = 1_000;
    const { client, requests, emitServerMessage } = createFakeCodexClient(
      (method) => {
        if (method === "thread/resume") {
          return { thread: { id: "thread-idle", cwd: "/repo" } };
        }
        if (method === "turn/start") {
          return { turn: { id: "turn-1" } };
        }
        if (method === "thread/read") {
          return { thread: { id: "thread-idle", status: { type: "idle" } } };
        }
        if (method === "thread/backgroundTerminals/clean") {
          throw { code: -32601, message: "Method not found" };
        }
        if (method === "thread/unsubscribe") {
          return { status: "unsubscribed" };
        }
        return {};
      },
      { now: () => now },
    );

    // Subscribe the thread via turn/start + turn/completed, then advance clock past idleMs.
    await client.startTurn({
      threadId: "thread-idle",
      input: [{ type: "text", text: "hi" }],
    });
    emitServerMessage({
      method: "turn/completed",
      params: { threadId: "thread-idle", turn: { id: "turn-1", status: "completed" } },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    now = 100_000;
    const unsubscribed = await client.unsubscribeIdleThreads({
      idleMs: 10_000,
      isThreadBusy: () => false,
    });

    expect(unsubscribed).toEqual(["thread-idle"]);
    const methods = requests.map((r) => r.method);
    const cleanIdx = methods.indexOf("thread/backgroundTerminals/clean");
    const unsubIdx = methods.indexOf("thread/unsubscribe");
    expect(cleanIdx).toBeGreaterThan(-1);
    expect(unsubIdx).toBeGreaterThan(cleanIdx);
    await client.close();
  });

  it("normalizes windows/worldWritableWarning and mcpServer/elicitation/request openai/form aliases", async () => {
    const notifications: AppServerNotification[] = [];
    const serverRequests: unknown[] = [];
    const { client, emitServerMessage } = createFakeCodexClient(() => ({}));
    client.onNotification((n) => {
      notifications.push(n);
    });
    client.onRequest((request) => {
      serverRequests.push(request);
      return { action: "cancel" };
    });

    await client.readConfigRequirements();

    emitServerMessage({
      method: "windows/worldWritableWarning",
      params: {
        samplePaths: ["C:\\repo", "C:\\shared"],
        extraCount: 2,
        failedScan: false,
      },
    });

    emitServerMessage({
      id: "req-elicit-1",
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread-1",
        turnId: "turn-1",
        serverName: "cua_repl",
        mode: "openai/form",
        message: "Allow Computer Use click?",
        requestedSchema: { type: "object", properties: {} },
        _meta: { connector_id: "computer-use", app_name: "Safari" },
      },
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(notifications).toContainEqual(
      expect.objectContaining({
        method: "warning",
        params: expect.objectContaining({
          message: expect.stringContaining("world-writable"),
        }),
      }),
    );

    expect(serverRequests).toContainEqual(
      expect.objectContaining({
        method: "mcpServer/elicitation/request",
        params: expect.objectContaining({
          requestId: "req-elicit-1",
          mode: "form",
          serverName: "cua_repl",
        }),
      }),
    );
    await client.close();
  });

  it("surfaces reasoning, imageGeneration, and sleep items on readThread replay and skips empty reasoning", async () => {
    const { client } = createFakeCodexClient((method) => {
      if (method === "thread/read") {
        return {
          thread: {
            id: "thread-replay-1",
            cwd: "/repo",
            turns: [
              {
                id: "turn-1",
                status: "completed",
                items: [
                  {
                    type: "userMessage",
                    id: "u-1",
                    content: [{ type: "text", text: "Generate an icon" }],
                  },
                  {
                    type: "reasoning",
                    id: "reason-empty",
                    summary: [],
                    content: [],
                  },
                  {
                    type: "reasoning",
                    id: "reason-visible",
                    summary: ["Designing minimalist copper icon."],
                    content: ["Considering contrast on dark background."],
                  },
                  {
                    type: "sleep",
                    id: "sleep-1",
                    durationMs: 1_500,
                  },
                  {
                    type: "imageGeneration",
                    id: "img-1",
                    status: "completed",
                    revisedPrompt: "Minimalist copper icon on transparent canvas",
                    savedPath: "/tmp/copper-icon.png",
                    transparentBackground: true,
                    result: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
                  },
                  {
                    type: "agentMessage",
                    id: "a-1",
                    text: "Done!",
                  },
                ],
              },
            ],
          },
        };
      }
      return {};
    });

    const replay = await client.readThread({ threadId: "thread-replay-1" });
    const entryTypes = replay.entries.map((entry) => `${entry.type}:${entry.id}`);
    expect(entryTypes).not.toContain("reasoning:reason-empty");
    expect(entryTypes).toContain("reasoning:reason-visible");

    const reasoning = replay.entries.find((e) => e.id === "reason-visible");
    expect(reasoning).toMatchObject({
      type: "reasoning",
      id: "reason-visible",
      summary: ["Designing minimalist copper icon."],
      content: ["Considering contrast on dark background."],
    });

    const activities = replay.entries.filter((e) => e.type === "activity");
    const allDetails = activities.flatMap((a) => a.details);
    expect(allDetails).toContainEqual(
      expect.objectContaining({
        id: "sleep-1",
        label: "Slept for 1.5s",
        status: "completed",
      }),
    );
    expect(allDetails).toContainEqual(
      expect.objectContaining({
        id: "img-1",
        label: "Generated image",
        status: "completed",
        imageGeneration: expect.objectContaining({
          revisedPrompt: "Minimalist copper icon on transparent canvas",
          savedPath: "/tmp/copper-icon.png",
          transparentBackground: true,
        }),
      }),
    );
    await client.close();
  });
});
