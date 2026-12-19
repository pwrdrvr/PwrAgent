import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { AppServerNotification } from "@pwragent/shared/contracts/normalized-app-server";
import { navigationQueryEventRequiresRefresh } from "@pwragent/shared/navigation-query-events";
import {
  CodexAppServerClient,
  type CodexClientOptions,
} from "../codex-app-server/client";
import type { CodexClientHost, CodexClientTransport } from "../codex-app-server/host";

type LogEntry = {
  level: "debug" | "info" | "warn" | "error";
  event: string;
  payload?: Record<string, unknown>;
};

type RequestHandler = (method: string, params: unknown) => unknown | Promise<unknown>;

function createFakeCodexClient(
  handler: RequestHandler = () => ({}),
  options: CodexClientOptions = {},
): {
  client: CodexAppServerClient;
  logs: LogEntry[];
  notifications: AppServerNotification[];
  emitServerMessage: (message: Record<string, unknown>) => void;
  flush: () => Promise<void>;
} {
  const logs: LogEntry[] = [];
  const notifications: AppServerNotification[] = [];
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

  const logger = {
    debug(event: string, payload?: Record<string, unknown>) {
      logs.push({ level: "debug", event, payload });
    },
    info(event: string, payload?: Record<string, unknown>) {
      logs.push({ level: "info", event, payload });
    },
    warn(event: string, payload?: Record<string, unknown>) {
      logs.push({ level: "warn", event, payload });
    },
    error(event: string, payload?: Record<string, unknown>) {
      logs.push({ level: "error", event, payload });
    },
  };

  const host: CodexClientHost = {
    createTransport: () => transport,
    clientInfo: { name: "pwragent-test", title: "PwrAgent Test" },
    logger,
    rpcLogger: { debug() {}, info() {}, warn() {}, error() {} },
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
  client.onNotification((notification) => {
    notifications.push(notification);
  });

  return {
    client,
    logs,
    notifications,
    emitServerMessage: (message) => messageHandler?.(JSON.stringify(message)),
    flush: async () => {
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

const KNOWN_HANDLED_METHODS = [
  "thread/closed",
  "thread/settings/updated",
  "item/mcpToolCall/progress",
  "item/reasoning/summaryTextDelta",
  "item/reasoning/summaryPartAdded",
  "item/reasoning/textDelta",
] as const;

function sampleParamsForMethod(method: string, threadId: string): Record<string, unknown> {
  switch (method) {
    case "thread/closed":
      return { threadId };
    case "thread/settings/updated":
      return { threadId, threadSettings: { model: "gpt-5.4", effort: "medium" } };
    case "item/mcpToolCall/progress":
      return { threadId, turnId: "turn-1", itemId: "item-1", message: "Working" };
    case "item/reasoning/summaryTextDelta":
      return { threadId, turnId: "turn-1", itemId: "item-1", delta: "Thinking", summaryIndex: 0 };
    case "item/reasoning/summaryPartAdded":
      return { threadId, turnId: "turn-1", itemId: "item-1", summaryIndex: 0 };
    case "item/reasoning/textDelta":
      return { threadId, turnId: "turn-1", itemId: "item-1", delta: "Detail", contentIndex: 0 };
    default:
      return { threadId };
  }
}

describe("Codex notification recognition and helper-thread isolation", () => {
  it("recognizes thread/closed without logging an unknown codex notification warning", async () => {
    const { client, logs, notifications, emitServerMessage, flush } = createFakeCodexClient();
    try {
      await client.getInitializeResult();
      logs.length = 0;

      const threadId = "01a24b5d-89af-78a1-a2fd-b5b5ff5e3c5f";
      emitServerMessage({
        jsonrpc: "2.0",
        method: "thread/closed",
        params: { threadId },
      });
      await flush();

      expect(
        logs.filter((entry) => entry.event === "unknown codex notification"),
      ).toEqual([]);
      expect(notifications).toContainEqual({
        method: "thread/closed",
        params: { threadId },
      });
    } finally {
      await client.close();
    }
  });

  it("recognizes handled Codex reasoning and MCP progress notifications without unknown warnings", async () => {
    const { client, logs, emitServerMessage, flush } = createFakeCodexClient();
    try {
      await client.getInitializeResult();
      logs.length = 0;

      for (const method of KNOWN_HANDLED_METHODS) {
        emitServerMessage({
          jsonrpc: "2.0",
          method,
          params: sampleParamsForMethod(method, "thread-interactive-1"),
        });
      }
      await flush();

      expect(
        logs.filter((entry) => entry.event === "unknown codex notification"),
      ).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("property: known handled methods never warn as unknown while unmodeled methods warn once per connection", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.oneof(
            fc.record({
              kind: fc.constant("known" as const),
              method: fc.constantFrom(...KNOWN_HANDLED_METHODS),
              threadId: fc.stringMatching(/^t-[a-z0-9]{1,8}$/),
            }),
            fc.record({
              kind: fc.constant("unknown" as const),
              method: fc.constantFrom(
                "vendor/unmodeledAlpha",
                "vendor/unmodeledBeta",
                "vendor/unmodeledGamma",
              ),
              threadId: fc.stringMatching(/^t-[a-z0-9]{1,8}$/),
            }),
          ),
          { minLength: 1, maxLength: 12 },
        ),
        async (events) => {
          const { client, logs, emitServerMessage, flush } = createFakeCodexClient();
          try {
            await client.getInitializeResult();
            logs.length = 0;

            for (const event of events) {
              emitServerMessage({
                jsonrpc: "2.0",
                method: event.method,
                params: sampleParamsForMethod(event.method, event.threadId),
              });
            }
            await flush();

            const unknownWarnings = logs.filter(
              (entry) => entry.level === "warn" && entry.event === "unknown codex notification",
            );
            const warnedMethods = unknownWarnings.map((entry) => entry.payload?.method);
            const expectedUnknownMethods = new Set(
              events.filter((event) => event.kind === "unknown").map((event) => event.method),
            );
            expect(new Set(warnedMethods)).toEqual(expectedUnknownMethods);
            expect(warnedMethods).toHaveLength(expectedUnknownMethods.size);
          } finally {
            await client.close();
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("isolates late thread/closed after a cancelled helper turn unsubscribes", async () => {
    const helperThreadId = "01a24b5d-89af-78a1-a2fd-b5b5ff5e3c5f";
    const helperTurnId = "turn-helper-cancelled";
    const controller = new AbortController();

    const { client, logs, notifications, emitServerMessage, flush } = createFakeCodexClient(
      (method) => {
        switch (method) {
          case "model/list":
            return { data: [{ id: "gpt-5.4-mini", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
          case "account/read":
            return { account: { email: "test@example.com" } };
          case "config/read":
            return { config: { mcp_servers: {} } };
          case "thread/start":
            return {
              thread: { id: helperThreadId, cwd: "/tmp/helper" },
              instructionSources: [],
            };
          case "mcpServerStatus/list":
            return { data: [], nextCursor: null };
          case "turn/start":
            queueMicrotask(() => controller.abort());
            return { turn: { id: helperTurnId } };
          case "turn/interrupt":
          case "thread/unsubscribe":
            return {};
          default:
            return {};
        }
      },
    );

    try {
      const result = await client.generateStructuredObject({
        helper: "token_miser_focused_summaries",
        model: "gpt-5.4-mini",
        prompt: "Summarize noisy test output.",
        schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
        isMatch: (value): value is Record<string, unknown> =>
          typeof value === "object" && value !== null && "summary" in value,
        signal: controller.signal,
      });

      expect(result.status).toBe("failed");

      // Active helper set must already be empty so idle recycling is not blocked.
      const tracking = client as unknown as { helperThreadIds: Set<string> };
      expect(tracking.helperThreadIds.size).toBe(0);

      logs.length = 0;
      // Codex delivers thread/closed immediately after thread/unsubscribe resolves.
      emitServerMessage({
        jsonrpc: "2.0",
        method: "thread/closed",
        params: { threadId: helperThreadId },
      });
      // Interactive thread/closed on the same connection still reaches listeners.
      emitServerMessage({
        jsonrpc: "2.0",
        method: "thread/closed",
        params: { threadId: "interactive-thread-1" },
      });
      await flush();

      expect(
        logs.filter((entry) => entry.event === "unknown codex notification"),
      ).toEqual([]);
      expect(notifications).toEqual([
        { method: "thread/closed", params: { threadId: "interactive-thread-1" } },
      ]);
    } finally {
      await client.close();
    }
  });

  it("property: late notifications after helper turn cleanup never leak to listeners while interactive notifications pass through", async () => {
    const trailingMethodArb = fc.constantFrom(
      "thread/closed",
      "thread/status/changed",
      "turn/completed",
      "thread/tokenUsage/updated",
      "warning",
    );

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            outcome: fc.constantFrom("completed" as const, "cancelled" as const),
            trailing: fc.array(trailingMethodArb, { minLength: 1, maxLength: 4 }),
            interactiveClosed: fc.boolean(),
          }),
          { minLength: 1, maxLength: 4 },
        ),
        async (rounds) => {
          let nextHelperIndex = 0;
          const helperIds = new Set<string>();
          let currentController: AbortController | undefined;

          const { client, logs, notifications, emitServerMessage, flush } = createFakeCodexClient(
            (method) => {
              switch (method) {
                case "model/list":
                  return { data: [{ id: "gpt-5.4-mini", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
                case "account/read":
                  return { account: { email: "test@example.com" } };
                case "config/read":
                  return { config: { mcp_servers: {} } };
                case "thread/start": {
                  nextHelperIndex += 1;
                  const id = `helper-thread-${nextHelperIndex}`;
                  helperIds.add(id);
                  return { thread: { id, cwd: "/tmp/helper" }, instructionSources: [] };
                }
                case "mcpServerStatus/list":
                  return { data: [], nextCursor: null };
                case "turn/start": {
                  if (currentController) {
                    const abortController = currentController;
                    queueMicrotask(() => abortController.abort());
                    return { turn: { id: `turn-${nextHelperIndex}` } };
                  }
                  return {
                    turn: {
                      id: `turn-${nextHelperIndex}`,
                      items: [{ type: "agentMessage", text: JSON.stringify({ title: "Done" }) }],
                    },
                  };
                }
                case "turn/interrupt":
                case "thread/unsubscribe":
                  return {};
                default:
                  return {};
              }
            },
          );

          try {
            const expectedInteractiveIds: string[] = [];
            for (let i = 0; i < rounds.length; i += 1) {
              const round = rounds[i]!;
              currentController = round.outcome === "cancelled" ? new AbortController() : undefined;
              await client.generateStructuredObject({
                helper: "thread_titles",
                model: "gpt-5.4-mini",
                prompt: `Round ${i}`,
                schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
                isMatch: (value): value is Record<string, unknown> =>
                  typeof value === "object" && value !== null && "title" in value,
                ...(currentController ? { signal: currentController.signal } : {}),
              });

              const helperId = `helper-thread-${nextHelperIndex}`;
              for (const trailingMethod of round.trailing) {
                const params = trailingMethod === "thread/status/changed"
                  ? { threadId: helperId, status: { type: "idle" } }
                  : trailingMethod === "turn/completed"
                    ? { threadId: helperId, turn: { id: `turn-${nextHelperIndex}`, status: "interrupted", items: [] } }
                    : trailingMethod === "thread/tokenUsage/updated"
                      ? { threadId: helperId, tokenUsage: { total: { inputTokens: 1, outputTokens: 1 } } }
                      : trailingMethod === "warning"
                        ? { threadId: helperId, message: "late warning" }
                        : { threadId: helperId };
                emitServerMessage({ jsonrpc: "2.0", method: trailingMethod, params });
              }

              if (round.interactiveClosed) {
                const interactiveId = `interactive-${i}`;
                expectedInteractiveIds.push(interactiveId);
                emitServerMessage({
                  jsonrpc: "2.0",
                  method: "thread/closed",
                  params: { threadId: interactiveId },
                });
              }
            }

            await flush();

            const leaked = notifications.filter((notice) => {
              const threadId = "threadId" in notice.params ? notice.params.threadId : undefined;
              return typeof threadId === "string" && helperIds.has(threadId);
            });
            expect(leaked).toEqual([]);
            expect(
              notifications.map((notice) =>
                "threadId" in notice.params ? notice.params.threadId : undefined,
              ),
            ).toEqual(expectedInteractiveIds);
            expect(
              logs.filter((entry) => entry.event === "unknown codex notification"),
            ).toEqual([]);
          } finally {
            await client.close();
          }
        },
      ),
      { numRuns: 15 },
    );
  });

  it("wakes live-turn activity waiters on retired helper terminal notifications without leaking or invalidating listings", async () => {
    const helperThreadId = "01a24b78-5d54-78a1-a2fd-b5b5ff5e3c5f";
    const { client, notifications, emitServerMessage, flush } = createFakeCodexClient(
      (method) => {
        switch (method) {
          case "model/list":
            return { data: [{ id: "gpt-5.4-mini", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
          case "account/read":
            return { account: { email: "test@example.com" } };
          case "config/read":
            return { config: { mcp_servers: {} } };
          case "thread/start":
            return { thread: { id: helperThreadId, cwd: "/tmp/helper" }, instructionSources: [] };
          case "mcpServerStatus/list":
            return { data: [], nextCursor: null };
          case "turn/start":
            return {
              turn: {
                id: "turn-helper-1",
                items: [{ type: "agentMessage", text: JSON.stringify({ summary: "ok" }) }],
              },
            };
          case "thread/unsubscribe":
            return {};
          default:
            return {};
        }
      },
    );

    try {
      const result = await client.generateStructuredObject({
        helper: "token_miser_focused_summaries",
        model: "gpt-5.4-mini",
        prompt: "Summarize output.",
        schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
        isMatch: (value): value is Record<string, unknown> =>
          typeof value === "object" && value !== null && "summary" in value,
      });
      expect(result.status).toBe("ok");

      const internals = client as unknown as {
        liveTurnActivitySequence: number;
        activeThreadListingGeneration: number;
        waitForLiveTurnActivity: (sinceSequence: number) => Promise<void>;
      };
      const listingGenBefore = internals.activeThreadListingGeneration;

      const seqBeforeNotLoaded = internals.liveTurnActivitySequence;
      let wokeOnNotLoaded = false;
      const waitNotLoaded = internals.waitForLiveTurnActivity(seqBeforeNotLoaded).then(() => {
        wokeOnNotLoaded = true;
      });
      emitServerMessage({
        jsonrpc: "2.0",
        method: "thread/status/changed",
        params: { threadId: helperThreadId, status: { type: "notLoaded" } },
      });
      await flush();
      expect(wokeOnNotLoaded).toBe(true);
      await waitNotLoaded;
      expect(internals.liveTurnActivitySequence).toBeGreaterThan(seqBeforeNotLoaded);

      const seqBeforeClosed = internals.liveTurnActivitySequence;
      let wokeOnClosed = false;
      const waitClosed = internals.waitForLiveTurnActivity(seqBeforeClosed).then(() => {
        wokeOnClosed = true;
      });
      emitServerMessage({
        jsonrpc: "2.0",
        method: "thread/closed",
        params: { threadId: helperThreadId },
      });
      await flush();
      expect(wokeOnClosed).toBe(true);
      await waitClosed;
      expect(internals.liveTurnActivitySequence).toBeGreaterThan(seqBeforeClosed);

      expect(internals.activeThreadListingGeneration).toBe(listingGenBefore);
      expect(notifications).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("prioritizes an active helper thread when a previously retired helper thread ID is reused", async () => {
    const reusedThreadId = "helper-thread-reused";
    let turnNumber = 0;

    const fake = createFakeCodexClient(
      (method) => {
        switch (method) {
          case "model/list":
            return { data: [{ id: "gpt-5.4-mini", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
          case "account/read":
            return { account: { email: "test@example.com" } };
          case "config/read":
            return { config: { mcp_servers: {} } };
          case "thread/start":
            return { thread: { id: reusedThreadId, cwd: "/tmp/helper" }, instructionSources: [] };
          case "mcpServerStatus/list":
            return { data: [], nextCursor: null };
          case "turn/start": {
            turnNumber += 1;
            const turnId = `turn-reused-${turnNumber}`;
            const label = `answer-${turnNumber}`;
            queueMicrotask(() => {
              fake.emitServerMessage({
                jsonrpc: "2.0",
                method: "item/completed",
                params: {
                  threadId: reusedThreadId,
                  turnId,
                  item: { id: `item-${turnNumber}`, type: "agentMessage", text: JSON.stringify({ title: label }) },
                },
              });
              fake.emitServerMessage({
                jsonrpc: "2.0",
                method: "turn/completed",
                params: {
                  threadId: reusedThreadId,
                  turn: { id: turnId, status: "completed", items: [] },
                },
              });
            });
            return { turn: { id: turnId } };
          }
          case "thread/unsubscribe":
            return {};
          default:
            return {};
        }
      },
    );
    const { client, notifications } = fake;

    try {
      const first = await client.generateStructuredObject({
        helper: "thread_titles",
        model: "gpt-5.4-mini",
        prompt: "First turn",
        schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
        isMatch: (value): value is Record<string, unknown> =>
          typeof value === "object" && value !== null && "title" in value,
        turnTimeoutMs: 500,
      });
      expect(first).toMatchObject({ status: "ok", object: { title: "answer-1" } });

      const second = await client.generateStructuredObject({
        helper: "thread_titles",
        model: "gpt-5.4-mini",
        prompt: "Second turn on reused id",
        schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
        isMatch: (value): value is Record<string, unknown> =>
          typeof value === "object" && value !== null && "title" in value,
        turnTimeoutMs: 500,
      });
      expect(second).toMatchObject({ status: "ok", object: { title: "answer-2" } });
      expect(notifications).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("clears helper subscription tracking on failed unsubscribe so idle sweeps send zero thread/read RPCs", async () => {
    // Pinned MBT counterexample: helper thread/unsubscribe times out or reports not loaded,
    // followed by thread/status/changed (notLoaded) and an idle-thread sweep.
    const helperThreadId = "helper-unsub-failed-1";
    const readThreadIds: string[] = [];
    let clock = 1_000_000;

    const { client, notifications, emitServerMessage, flush } = createFakeCodexClient(
      (method, params) => {
        switch (method) {
          case "model/list":
            return { data: [{ id: "gpt-5.4-mini", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
          case "account/read":
            return { account: { email: "test@example.com" } };
          case "config/read":
            return { config: { mcp_servers: {} } };
          case "thread/start":
            return { thread: { id: helperThreadId, cwd: "/tmp/helper" }, instructionSources: [] };
          case "mcpServerStatus/list":
            return { data: [], nextCursor: null };
          case "turn/start":
            return {
              turn: {
                id: "turn-helper-unsub-fail",
                items: [{ type: "agentMessage", text: JSON.stringify({ summary: "ok" }) }],
              },
            };
          case "thread/unsubscribe":
            throw new Error("request timed out");
          case "thread/read":
            readThreadIds.push(String((params as { threadId?: string })?.threadId ?? ""));
            return { thread: { id: helperThreadId, status: { type: "notLoaded" } } };
          default:
            return {};
        }
      },
      { now: () => clock },
    );

    try {
      const result = await client.generateStructuredObject({
        helper: "token_miser_focused_summaries",
        model: "gpt-5.4-mini",
        prompt: "Summarize output.",
        schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
        isMatch: (value): value is Record<string, unknown> =>
          typeof value === "object" && value !== null && "summary" in value,
      });
      expect(result.status).toBe("ok");

      emitServerMessage({
        jsonrpc: "2.0",
        method: "thread/status/changed",
        params: { threadId: helperThreadId, status: { type: "notLoaded" } },
      });
      await flush();

      expect(client.getSubscribedThreadCount()).toBe(0);
      clock += 600_000;
      await client.unsubscribeIdleThreads({ idleMs: 60_000, isThreadBusy: () => false });
      expect(readThreadIds).toEqual([]);
      expect(notifications).toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("ignores helper MCP startup status updates and clears interactive entries on thread/closed", async () => {
    const helperThreadId = "helper-mcp-status-1";
    const { client, emitServerMessage, flush } = createFakeCodexClient(
      (method) => {
        switch (method) {
          case "model/list":
            return { data: [{ id: "gpt-5.4-mini", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
          case "account/read":
            return { account: { email: "test@example.com" } };
          case "config/read":
            return { config: { mcp_servers: {} } };
          case "thread/start":
            return { thread: { id: helperThreadId, cwd: "/tmp/helper" }, instructionSources: [] };
          case "mcpServerStatus/list":
            return { data: [], nextCursor: null };
          case "turn/start":
            return {
              turn: {
                id: "turn-helper-mcp",
                items: [{ type: "agentMessage", text: JSON.stringify({ summary: "ok" }) }],
              },
            };
          case "thread/unsubscribe":
            return {};
          default:
            return {};
        }
      },
    );

    try {
      await client.generateStructuredObject({
        helper: "token_miser_focused_summaries",
        model: "gpt-5.4-mini",
        prompt: "Summarize output.",
        schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
        isMatch: (value): value is Record<string, unknown> =>
          typeof value === "object" && value !== null && "summary" in value,
      });

      const internals = client as unknown as {
        mcpStartupStatusByContext: Map<string, Map<string, unknown>>;
      };

      emitServerMessage({
        jsonrpc: "2.0",
        method: "mcpServer/startupStatus/updated",
        params: { threadId: helperThreadId, name: "srv", status: "ready" },
      });
      emitServerMessage({
        jsonrpc: "2.0",
        method: "mcpServer/startupStatus/updated",
        params: { threadId: "interactive-mcp-1", name: "srv", status: "ready" },
      });
      await flush();

      expect(internals.mcpStartupStatusByContext.has(`thread:${helperThreadId}`)).toBe(false);
      expect(internals.mcpStartupStatusByContext.has("thread:interactive-mcp-1")).toBe(true);

      emitServerMessage({
        jsonrpc: "2.0",
        method: "thread/closed",
        params: { threadId: "interactive-mcp-1" },
      });
      await flush();

      expect(internals.mcpStartupStatusByContext.has("thread:interactive-mcp-1")).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("keeps leaked notifications, navigation refreshes, and retired-helper tracking bounded past the 256-entry cap", async () => {
    const n = 270;
    let seq = 0;
    const { client, logs, notifications, emitServerMessage, flush } = createFakeCodexClient(
      (method) => {
        switch (method) {
          case "model/list":
            return { data: [{ id: "gpt-5.4-mini", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
          case "account/read":
            return { account: { email: "test@example.com" } };
          case "config/read":
            return { config: { mcp_servers: {} } };
          case "thread/start":
            return { thread: { id: `bounded-helper-${++seq}`, cwd: "/tmp/helper" }, instructionSources: [] };
          case "mcpServerStatus/list":
            return { data: [], nextCursor: null };
          case "turn/start":
            return {
              turn: {
                id: `turn-${seq}`,
                items: [{ type: "agentMessage", text: JSON.stringify({ summary: "ok" }) }],
              },
            };
          case "thread/unsubscribe":
            return {};
          default:
            return {};
        }
      },
    );

    try {
      await client.getInitializeResult();
      const internals = client as unknown as {
        retiredHelperThreadIds: Map<string, true>;
        threadUnloadGenerations: Map<string, number>;
        activeThreadListingGeneration: number;
      };
      const listingGenBefore = internals.activeThreadListingGeneration;

      for (let i = 1; i <= n; i += 1) {
        await client.generateStructuredObject({
          helper: "token_miser_focused_summaries",
          model: "gpt-5.4-mini",
          prompt: "Summarize output.",
          schema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
          isMatch: (value): value is Record<string, unknown> =>
            typeof value === "object" && value !== null && "summary" in value,
        });
        emitServerMessage({
          jsonrpc: "2.0",
          method: "thread/status/changed",
          params: { threadId: `bounded-helper-${i}`, status: { type: "notLoaded" } },
        });
        emitServerMessage({
          jsonrpc: "2.0",
          method: "thread/closed",
          params: { threadId: `bounded-helper-${i}` },
        });
      }
      await flush();

      expect(notifications).toEqual([]);
      expect(
        notifications.filter((ev) => navigationQueryEventRequiresRefresh(ev.method, ev.params)),
      ).toEqual([]);
      expect(internals.activeThreadListingGeneration).toBe(listingGenBefore);
      expect(logs.filter((entry) => entry.event === "unknown codex notification")).toEqual([]);
      expect(client.getSubscribedThreadCount()).toBe(0);
      expect(internals.threadUnloadGenerations.size).toBe(0);
      expect(internals.retiredHelperThreadIds.size).toBe(256);
    } finally {
      await client.close();
    }
  });

  it("evaluates tagTitleHelperThread after ensureInitialized completes on a cold client", async () => {
    let portableDiscovery = false;
    let observedThreadSource: unknown;
    const { client } = createFakeCodexClient(
      (method, params) => {
        switch (method) {
          case "model/list":
            // Simulates resolveArgs -> providerRuntime.acquire() flipping portableDiscovery during cold init.
            portableDiscovery = true;
            return { data: [{ id: "gpt-5.4-mini", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
          case "account/read":
            return { account: { email: "test@example.com" } };
          case "config/read":
            return { config: { mcp_servers: {} } };
          case "mcpServerStatus/list":
            return { data: [], nextCursor: null };
          case "thread/start":
            observedThreadSource = (params as { threadSource?: unknown } | undefined)?.threadSource;
            return { thread: { id: "title-cold-1", cwd: "/tmp/helper" }, instructionSources: [] };
          case "turn/start":
            return {
              turn: {
                id: "turn-cold-1",
                items: [{ type: "agentMessage", text: JSON.stringify({ title: "Cold Init Title" }) }],
              },
            };
          case "thread/unsubscribe":
            return {};
          default:
            return {};
        }
      },
      { tagTitleHelperThread: () => portableDiscovery },
    );

    try {
      const result = await client.generateTitle({
        model: "gpt-5.4-mini",
        prompt: "Name this thread",
        promptVersion: "v1",
        schema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
        schemaName: "thread_title",
        timeoutMs: 5_000,
      });
      expect(result).toMatchObject({ status: "ok", object: { title: "Cold Init Title" } });
      expect(observedThreadSource).toBe("thread_title");
    } finally {
      await client.close();
    }
  });
});

const activityIds = [
  ...["threadId", "thread_id", "conversationId", "conversation_id"].map(key => ({ [key]: "helper" })),
  ...["thread", "session"].flatMap(name => ["id", "threadId", "thread_id", "conversationId"]
    .map(key => ({ [name]: { [key]: "helper" } }))),
];
it.each(["overload", "unrelated", ...activityIds])(
  "requires matched ingress evidence for an exact helper retry (%j)", async scenario => {
    const fake = createFakeCodexClient(method => {
      switch (method) {
        case "model/list": return { data: [{ id: "gpt-5.4-mini", supportedReasoningEfforts: [{ reasoningEffort: "low" }] }] };
        case "config/read": return { config: { mcp_servers: {} } };
        case "thread/start": return { thread: { id: "helper", cwd: "/tmp/helper" }, instructionSources: [] };
        case "mcpServerStatus/list": return { data: [], nextCursor: null };
        case "turn/start":
          if (typeof scenario === "object") {
            fake.emitServerMessage({ method: "turn/started", params: { ...scenario, turn: { id: "accepted" } } });
          }
          throw Object.assign(Error("Server overloaded; retry later."), { code: scenario === "unrelated" ? -32603 : -32001 });
        default: return {};
      }
    });
    try {
      const call = fake.client.generateStructuredObject({
        helper: "automation_prompts", model: "gpt-5.4-mini", requireExactModel: true, disableExecution: true,
        prompt: "Answer", schema: { type: "object" }, isMatch: (value): value is Record<string, unknown> => !!value,
      });
      if (scenario === "overload") await expect(call).rejects.toMatchObject({ reason: "overloaded" });
      else await expect(call).resolves.toMatchObject({ status: "failed" });
    } finally {
      await fake.client.close();
    }
  },
);
