import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type {
  AcpBackendId,
  AppServerPendingRequestNotification,
  AppServerThreadSummary,
  LinkedDirectorySummary,
} from "@pwragent/shared/contracts/normalized-app-server";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import { AcpAgentClient, type AcpJsonRpcTransport } from "../acp/acp-client";
import { AcpSessionReplayNormalizer } from "../acp/acp-session-normalizer";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import {
  AcpBackendAdapter,
  describeInstalledAcpBackend,
  type AcpRuntimeClient,
  type AcpSessionStoreLike,
} from "../app-server/acp-backend-adapter";
import { isAcpPermissionRequest } from "../app-server/backend-registry-notifications";
import { detachOwnedThreadDirectory } from "../app-server/thread-directory-detach";
import { federationEventClassForMethod } from "../federation/federation-runtime";
import { contextUsageSummaryFromValue } from "../messaging/core/messaging-controller";
import { summarizeToolActivityFromBackendEvent } from "../messaging/core/messaging-tool-activity";

class FakeJsonRpcTransport implements AcpJsonRpcTransport {
  readonly requests: Array<{ method: string; params?: Record<string, unknown> }> = [];
  private notificationHandler?: (
    method: string,
    params: Record<string, unknown>,
  ) => void;
  private requestHandler?: (
    method: string,
    params: Record<string, unknown>,
    id?: number | string,
  ) => unknown;

  constructor(
    private readonly responder: (
      method: string,
      params?: Record<string, unknown>,
    ) => unknown | Promise<unknown>,
  ) {}

  async start(): Promise<void> {}

  async close(): Promise<void> {}

  async request(
    method: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> {
    this.requests.push({ method, params });
    return await this.responder(method, params);
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    this.requests.push({ method, params });
  }

  onNotification(
    listener: (method: string, params: Record<string, unknown>) => void,
  ): () => void {
    this.notificationHandler = listener;
    return () => {
      this.notificationHandler = undefined;
    };
  }

  onRequest(
    listener: (
      method: string,
      params: Record<string, unknown>,
      id?: number | string,
    ) => unknown,
  ): () => void {
    this.requestHandler = listener;
    return () => {
      this.requestHandler = undefined;
    };
  }

  onError(): () => void {
    return () => undefined;
  }

  onClose(): () => void {
    return () => undefined;
  }

  emitNotification(method: string, params: Record<string, unknown> = {}): void {
    this.notificationHandler?.(method, params);
  }

  async sendServerRequest(
    id: number | string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<unknown> {
    if (!this.requestHandler) {
      throw new Error("No request handler registered");
    }
    return await this.requestHandler(method, params, id);
  }
}

const emptyReplay = () => ({
  entries: [],
  messages: [],
  pagination: { supportsPagination: false, hasPreviousPage: false },
  threadStatus: "idle" as const,
});

function createInMemorySessionStore(): AcpSessionStoreLike & {
  sessions: Map<string, AcpSessionMetadata>;
  upsertSession: (metadata: AcpSessionMetadata) => void;
  deleteSession: (backendId: AcpBackendId, sessionId: string) => void;
} {
  const sessions = new Map<string, AcpSessionMetadata>();
  const key = (backendId: AcpBackendId, sessionId: string) => `${backendId}:${sessionId}`;
  return {
    sessions,
    getSession: (backendId, sessionId) => sessions.get(key(backendId, sessionId)),
    listSessions: (backendId, params) =>
      [...sessions.values()].filter(
        (session) =>
          session.backendId === backendId
          && Boolean(session.archivedAt) === Boolean(params?.archived),
      ),
    upsertSession: (metadata) => {
      sessions.set(key(metadata.backendId, metadata.sessionId), { ...metadata });
    },
    deleteSession: (backendId, sessionId) => {
      sessions.delete(key(backendId, sessionId));
    },
  };
}

function createInMemoryAgentStore(agents: AcpInstalledAgentRecord[]) {
  const byId = new Map(agents.map((agent) => [agent.backendId, agent]));
  return {
    getInstalledAgent: (backendId: AcpBackendId) => byId.get(backendId),
    listInstalledAgents: () => [...byId.values()],
    upsertInstalledAgent: (record: AcpInstalledAgentRecord) => {
      byId.set(record.backendId, record);
    },
  };
}

function buildInstalledV2Agent(
  overrides: Partial<AcpInstalledAgentRecord> = {},
): AcpInstalledAgentRecord {
  return {
    backendId: "acp:kimi" as AcpBackendId,
    registryId: "kimi",
    name: "Kimi Code CLI",
    version: "2.1.0",
    distributionKind: "binary",
    distributionSource: "/usr/local/bin/kimi",
    installStatus: "installed",
    authStatus: "authenticated",
    verificationStatus: "verified",
    allowlistRuleId: "kimi-official",
    installedAt: 1000,
    updatedAt: 1000,
    launchDescriptor: {
      backendId: "acp:kimi" as AcpBackendId,
      registryId: "kimi",
      distributionKind: "binary",
      command: "/usr/local/bin/kimi",
      args: ["acp"],
      env: {},
    },
    runtimeCapabilities: {
      schemaVersion: 1,
      status: "discovered",
      protocolVersion: 2,
      protocolGeneration: 2,
      checkedAt: 1000,
      agentCapabilities: {
        loadSession: true,
        session: {
          list: true,
          resume: true,
          fork: true,
          close: true,
          delete: true,
          additionalDirectories: true,
        },
        auth: { logout: true },
        providers: true,
      },
    },
    ...overrides,
  };
}

describe("ACP cross-layer v1/v2 wiring", () => {
  it("wires onElicitationComplete in createDefaultClient to emit mcpServer/elicitation/complete and classifies it for Federation", async () => {
    const store = createInMemorySessionStore();
    const events: AgentEvent[] = [];
    const transport = new FakeJsonRpcTransport((method) => {
      if (method === "initialize") {
        return {
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
        };
      }
      if (method === "session/new") {
        return { sessionId: "sess-1" };
      }
      return {};
    });

    const agent = buildInstalledV2Agent();
    const adapter = new AcpBackendAdapter({
      acpAgentStore: createInMemoryAgentStore([agent]),
      acpSessionStore: store,
      acpRolloutStore: {
        appendUpdate: () => undefined,
        readReplay: () => emptyReplay(),
        readUpdates: () => [],
        deleteSession: () => undefined,
      },
      captureStores: [],
      createAcpTransport: () => transport,
      discoverLocalAcpAgents: async () => [buildInstalledV2Agent()],
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ action: "accept" }),
    });

    const client = await adapter.getClient("acp:kimi");
    await client.startSession({
      cwd: "/repo",
      executionMode: "default",
      title: "OAuth thread",
    });

    const response = await transport.sendServerRequest(42, "elicitation/create", {
      sessionId: "sess-1",
      mode: "url",
      url: "https://example.com/oauth",
      elicitationId: "elicit-123",
      message: "Sign in to continue",
    });
    expect(response).toEqual({ action: "accept" });

    transport.emitNotification("elicitation/complete", {
      elicitationId: "elicit-123",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(events).toContainEqual({
      backend: "acp:kimi",
      notification: {
        method: "mcpServer/elicitation/complete",
        params: {
          threadId: "sess-1",
          elicitationId: "elicit-123",
          requestId: "42",
        },
      },
    });
    expect(federationEventClassForMethod("mcpServer/elicitation/complete")).toBe("pending_requests");
  });

  it("emits live notice, compaction_update, plan_update, terminal_update, and usage_update.cost during active turns", async () => {
    const store = createInMemorySessionStore();
    const events: AgentEvent[] = [];
    let resolvePrompt!: (value: unknown) => void;
    const transport = new FakeJsonRpcTransport((method) => {
      if (method === "initialize") {
        return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
      }
      if (method === "session/new") {
        return { sessionId: "sess-live" };
      }
      if (method === "session/prompt") {
        return new Promise((resolve) => {
          resolvePrompt = resolve;
        });
      }
      return {};
    });

    const agent = buildInstalledV2Agent();
    const adapter = new AcpBackendAdapter({
      acpAgentStore: createInMemoryAgentStore([agent]),
      acpSessionStore: store,
      acpRolloutStore: {
        appendUpdate: () => undefined,
        readReplay: () => emptyReplay(),
        readUpdates: () => [],
        deleteSession: () => undefined,
      },
      captureStores: [],
      createAcpTransport: () => transport,
      discoverLocalAcpAgents: async () => [buildInstalledV2Agent()],
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "approve" }),
    });

    const client = await adapter.getClient("acp:kimi");
    await client.startSession({
      cwd: "/repo",
      executionMode: "default",
      title: "Live updates",
    });
    const promptPromise = client.startPrompt({
      sessionId: "sess-live",
      prompt: "run checks",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    transport.emitNotification("session/update", {
      sessionId: "sess-live",
      update: {
        sessionUpdate: "notice",
        severity: "warning",
        title: "Quota low",
      },
    });
    transport.emitNotification("session/update", {
      sessionId: "sess-live",
      update: {
        sessionUpdate: "plan_update",
        plan: {
          planId: "p1",
          type: "items",
          entries: [{ content: "Run tests", status: "in_progress" }],
        },
      },
    });
    transport.emitNotification("session/update", {
      sessionId: "sess-live",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "c1",
        status: "completed",
      },
    });
    transport.emitNotification("session/update", {
      sessionId: "sess-live",
      update: {
        sessionUpdate: "terminal_update",
        terminalId: "t1",
        command: "pnpm lint",
        exitStatus: { exitCode: 0 },
      },
    });
    transport.emitNotification("session/update", {
      sessionId: "sess-live",
      update: {
        sessionUpdate: "usage_update",
        used: 25_000,
        size: 100_000,
        cost: { amount: 0.12, currency: "USD" },
      },
    });
    // Re-emitting with same tokens but updated cost must emit again.
    transport.emitNotification("session/update", {
      sessionId: "sess-live",
      update: {
        sessionUpdate: "usage_update",
        used: 25_000,
        size: 100_000,
        cost: { amount: 0.18, currency: "USD" },
      },
    });

    resolvePrompt({ stopReason: "end_turn" });
    await promptPromise;
    await new Promise((resolve) => setTimeout(resolve, 0));

    const methods = events.map((event) => event.notification.method);
    expect(methods).toContain("warning");
    expect(methods).toContain("turn/plan/updated");
    expect(methods).toContain("thread/compacted");

    const contextWindowEvents = events.filter(
      (event) => event.notification.method === "thread/contextWindow/updated",
    );
    expect(contextWindowEvents).toHaveLength(2);
    expect(contextWindowEvents[0]?.notification.params).toMatchObject({
      threadId: "sess-live",
      usedTokens: 25_000,
      modelContextWindow: 100_000,
      cost: { amount: 0.12, currency: "USD" },
    });
    expect(contextWindowEvents[1]?.notification.params).toMatchObject({
      threadId: "sess-live",
      usedTokens: 25_000,
      modelContextWindow: 100_000,
      cost: { amount: 0.18, currency: "USD" },
    });

    const compactionEvent = events.find(
      (event) =>
        event.notification.method === "item/completed"
        && (event.notification.params as { item?: { type?: string } }).item?.type === "contextCompaction",
    );
    expect(compactionEvent).toBeDefined();
    expect(summarizeToolActivityFromBackendEvent(compactionEvent!)).toMatchObject({
      kind: "tool",
      status: "completed",
      title: "Compacted context",
    });
  });

  it("formats ACP contextWindow and cost in Messaging contextUsageSummaryFromValue", () => {
    expect(
      contextUsageSummaryFromValue({
        usedTokens: 45_000,
        modelContextWindow: 200_000,
        cost: { amount: 0.045, currency: "USD" },
      }),
    ).toBe("Context: 45,000 / 200,000 (23%) · $0.045");

    expect(
      contextUsageSummaryFromValue({
        usedTokens: 100_000,
        modelContextWindow: 200_000,
        cost: { amount: 1.25, currency: "EUR" },
      }),
    ).toBe("Context: 100,000 / 200,000 (50%) · 1.25 EUR");

    expect(
      contextUsageSummaryFromValue({
        cost: { amount: 0.25, currency: "USD" },
        last_token_usage: {
          input_tokens: 1_000,
          cached_input_tokens: 200,
          output_tokens: 300,
        },
      }),
    ).toBe("Latest request usage: 800 uncached in · 200 cached · 300 out · $0.25");
  });

  it("advertises extended ACP methods and forkThread capability in describeInstalledAcpBackend", () => {
    const v2Backend = describeInstalledAcpBackend(buildInstalledV2Agent());
    expect(v2Backend.methods).toEqual([
      "session/new",
      "session/load",
      "session/list",
      "session/resume",
      "session/fork",
      "session/close",
      "session/delete",
      "session/prompt",
      "session/cancel",
      "auth/logout",
      "providers/list",
    ]);
    expect(v2Backend.capabilities.forkThread).toBe(true);

    const v1Backend = describeInstalledAcpBackend(
      buildInstalledV2Agent({
        runtimeCapabilities: {
          schemaVersion: 1,
          status: "discovered",
          protocolVersion: 1,
          protocolGeneration: 1,
          checkedAt: 1000,
          agentCapabilities: {
            loadSession: true,
            auth: { logout: true },
            providers: true,
          },
        },
      }),
    );
    expect(v1Backend.methods).toContain("logout");
    expect(v1Backend.methods).not.toContain("auth/logout");
    expect(v1Backend.methods).not.toContain("providers/list");
  });

  it("resumes resume-only v1 and loadSession:false v2 agents via session/resume", async () => {
    for (const scenario of [
      {
        label: "v1 resume-only",
        initResult: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: false,
            sessionCapabilities: { resume: {} },
          },
        },
      },
      {
        label: "v2 loadSession false",
        initResult: {
          protocolVersion: 2,
          info: { name: "kimi", version: "2.1.0" },
          capabilities: {},
        },
      },
    ]) {
      const store = createInMemorySessionStore();
      const transport = new FakeJsonRpcTransport((method) => {
        if (method === "initialize") {
          return scenario.initResult;
        }
        return {};
      });
      const client = new AcpAgentClient({
        backendId: "acp:kimi",
        store,
        transport,
      });
      await client.initialize();
      const session: AcpSessionMetadata = {
        backendId: "acp:kimi",
        sessionId: `sess-${scenario.label}`,
        title: scenario.label,
        cwd: "/repo",
        createdAt: 1000,
        updatedAt: 1000,
        executionMode: "default",
        status: "idle",
      };
      store.upsertSession!(session);

      await client.resumeSession(session);
      expect(
        transport.requests.filter((request) => request.method === "session/resume"),
        scenario.label,
      ).toHaveLength(1);
      expect(
        transport.requests.filter((request) => request.method === "session/load"),
        scenario.label,
      ).toHaveLength(0);
    }
  });

  it("routes AcpBackendAdapter.resumeSession through ensureSessionOperation with rebound IDs and local history hydration", async () => {
    const store = createInMemorySessionStore();
    const events: AgentEvent[] = [];
    let resumeUpdatesSent = false;
    const transport = new FakeJsonRpcTransport((method) => {
      if (method === "initialize") {
        return {
          protocolVersion: 2,
          info: { name: "kimi", version: "2.1.0" },
          capabilities: {},
        };
      }
      if (method === "session/resume") {
        resumeUpdatesSent = true;
        transport.emitNotification("session/update", {
          sessionId: "remote-agent-session-99",
          update: {
            sessionUpdate: "session_info_update",
            title: "Resumed rebound session",
          },
        });
        return {};
      }
      return {};
    });

    const reboundSession: AcpSessionMetadata = {
      backendId: "acp:kimi",
      sessionId: "app-session-1",
      agentSessionId: "remote-agent-session-99",
      title: "Untitled thread",
      titleSource: "fallback",
      cwd: "/repo",
      createdAt: 1000,
      updatedAt: 1000,
      executionMode: "default",
      status: "idle",
    };
    store.upsertSession!(reboundSession);

    const agent = buildInstalledV2Agent();
    const adapter = new AcpBackendAdapter({
      acpAgentStore: createInMemoryAgentStore([agent]),
      acpSessionStore: store,
      acpRolloutStore: {
        appendUpdate: () => undefined,
        readReplay: () => emptyReplay(),
        readUpdates: () => [
          {
            type: "update" as const,
            receivedAt: 1000,
            update: {
              kind: "user_message_chunk",
              content: { type: "text", text: "Prior prompt before restart" },
            },
          },
          {
            type: "update" as const,
            receivedAt: 1100,
            update: {
              kind: "agent_message_chunk",
              content: { type: "text", text: "Prior answer before restart" },
            },
          },
        ],
        deleteSession: () => undefined,
      },
      captureStores: [],
      createAcpTransport: () => transport,
      discoverLocalAcpAgents: async () => [buildInstalledV2Agent()],
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "approve" }),
    });

    await adapter.resumeSession("acp:kimi", "app-session-1");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(resumeUpdatesSent).toBe(true);
    const client = await adapter.getClient("acp:kimi");
    expect(client.ownsSession?.("app-session-1")).toBe(true);
    // Updates arriving during session/resume resolved to the app sessionId.
    expect(events).toContainEqual({
      backend: "acp:kimi",
      notification: {
        method: "thread/name/updated",
        params: {
          threadId: "app-session-1",
          threadName: "Resumed rebound session",
          titleSource: "derived",
        },
      },
    });
    // Local rollout history survived session/resume without provider replay.
    const replay = client.readReplay("app-session-1");
    expect(replay.messages.map((message) => message.text)).toEqual([
      "Prior prompt before restart",
      "Prior answer before restart",
    ]);

    // A second resumeSession before starting a prompt must not re-send session/resume.
    await adapter.resumeSession("acp:kimi", "app-session-1");
    expect(
      transport.requests.filter((request) => request.method === "session/resume"),
    ).toHaveLength(1);
  });

  it("deduplicates thread/compacted while still emitting updated compaction_update summary and error fields", async () => {
    const store = createInMemorySessionStore();
    const events: AgentEvent[] = [];
    let resolvePrompt!: (value: unknown) => void;
    const transport = new FakeJsonRpcTransport((method) => {
      if (method === "initialize") {
        return { protocolVersion: 2, agentCapabilities: { loadSession: true } };
      }
      if (method === "session/new") {
        return { sessionId: "sess-compact" };
      }
      if (method === "session/prompt") {
        return new Promise((resolve) => {
          resolvePrompt = resolve;
        });
      }
      return {};
    });

    const adapter = new AcpBackendAdapter({
      acpAgentStore: createInMemoryAgentStore([buildInstalledV2Agent()]),
      acpSessionStore: store,
      acpRolloutStore: {
        appendUpdate: () => undefined,
        readReplay: () => emptyReplay(),
        readUpdates: () => [],
        deleteSession: () => undefined,
      },
      captureStores: [],
      createAcpTransport: () => transport,
      discoverLocalAcpAgents: async () => [buildInstalledV2Agent()],
      emit: async (event) => {
        events.push(event);
      },
      handleServerRequest: async () => ({ decision: "approve" }),
    });

    const client = await adapter.getClient("acp:kimi");
    await client.startSession({
      cwd: "/repo",
      executionMode: "default",
      title: "Compaction dedup",
    });
    const promptPromise = client.startPrompt({
      sessionId: "sess-compact",
      prompt: "compact",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    transport.emitNotification("session/update", {
      sessionId: "sess-compact",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "cmp-1",
        status: "completed",
      },
    });
    transport.emitNotification("session/update", {
      sessionId: "sess-compact",
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "cmp-1",
        status: "completed",
        summary: "Condensed 42 turns",
      },
    });

    resolvePrompt({ stopReason: "end_turn" });
    await promptPromise;
    await new Promise((resolve) => setTimeout(resolve, 0));

    const compactedEvents = events.filter(
      (event) => event.notification.method === "thread/compacted",
    );
    expect(compactedEvents).toHaveLength(1);

    const compactionItems = events.filter(
      (event) =>
        event.notification.method === "item/completed"
        && (event.notification.params as { item?: { type?: string } }).item?.type === "contextCompaction",
    );
    expect(compactionItems).toHaveLength(2);
    const secondCompactionParams = compactionItems[1]?.notification.params as
      | { item?: { summary?: string } }
      | undefined;
    expect(secondCompactionParams?.item?.summary).toBe("Condensed 42 turns");
  });

  it("populates replay().contextWindow with reported cost in AcpSessionReplayNormalizer and preserves it across costless updates", () => {
    const normalizer = new AcpSessionReplayNormalizer();
    normalizer.apply({
      sessionId: "sess-1",
      receivedAt: 1000,
      update: {
        sessionUpdate: "usage_update",
        used: 40_000,
        size: 200_000,
        cost: { amount: 0.045, currency: "USD" },
      },
    });
    expect(normalizer.replay().contextWindow).toEqual({
      usedTokens: 40_000,
      modelContextWindow: 200_000,
      cost: { amount: 0.045, currency: "USD" },
    });

    // Subsequent costless usage_update updates tokens while preserving reported cost.
    normalizer.apply({
      sessionId: "sess-1",
      receivedAt: 2000,
      update: {
        sessionUpdate: "usage_update",
        used: 55_000,
        size: 200_000,
      },
    });
    expect(normalizer.replay().contextWindow).toEqual({
      usedTokens: 55_000,
      modelContextWindow: 200_000,
      cost: { amount: 0.045, currency: "USD" },
    });

    // Completed compaction clears stale context fill but keeps reported cost for the next reading.
    normalizer.apply({
      sessionId: "sess-1",
      receivedAt: 3000,
      update: {
        sessionUpdate: "compaction_update",
        compactionId: "cmp-1",
        status: "completed",
      },
    });
    expect(normalizer.replay().contextWindow).toBeUndefined();

    normalizer.apply({
      sessionId: "sess-1",
      receivedAt: 4000,
      update: {
        sessionUpdate: "usage_update",
        used: 12_000,
        size: 200_000,
      },
    });
    expect(normalizer.replay().contextWindow).toEqual({
      usedTokens: 12_000,
      modelContextWindow: 200_000,
      cost: { amount: 0.045, currency: "USD" },
    });
  });

  it("wires forkSession, deleteSession, resumeSession, and persisted additionalDirectories across ACP restarts", async () => {
    const store = createInMemorySessionStore();
    const rolloutDeleted: Array<{ backendId: string; sessionId: string }> = [];
    const clientCalls: {
      fork: unknown[];
      del: string[];
      resume: unknown[];
      setDirs: Array<{ sessionId: string; dirs: readonly string[] }>;
    } = { fork: [], del: [], resume: [], setDirs: [] };

    const makeFakeClient = (): AcpRuntimeClient => ({
      initialize: async () => undefined,
      dispose: async () => undefined,
      cancelSession: async () => undefined,
      ensureSession: async () => undefined,
      loadSession: async () => ({
        entries: [],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
        threadStatus: "idle",
      }),
      readReplay: () => ({
        entries: [],
        messages: [],
        pagination: { supportsPagination: false, hasPreviousPage: false },
        threadStatus: "idle",
      }),
      refreshSession: async () => undefined,
      startSession: async (params) => {
        const meta: AcpSessionMetadata = {
          backendId: "acp:kimi",
          sessionId: params.sessionId ?? "sess-main",
          title: params.title ?? "Untitled thread",
          cwd: params.cwd,
          ...(params.additionalDirectories?.length
            ? { additionalDirectories: [...params.additionalDirectories] }
            : {}),
          createdAt: 1000,
          updatedAt: 1000,
          executionMode: params.executionMode,
          status: "idle",
        };
        store.upsertSession!(meta);
        return meta;
      },
      startPrompt: async (params) => ({ sessionId: params.sessionId, turnId: "turn-1" }),
      ownsSession: () => false,
      forkSession: async (params) => {
        clientCalls.fork.push(params);
        const forked: AcpSessionMetadata = {
          backendId: "acp:kimi",
          sessionId: "sess-forked",
          title: params.title ?? "Forked",
          cwd: params.cwd,
          ...(params.additionalDirectories?.length
            ? { additionalDirectories: [...params.additionalDirectories] }
            : {}),
          createdAt: 2000,
          updatedAt: 2000,
          executionMode: params.executionMode ?? "default",
          status: "idle",
        };
        store.upsertSession!(forked);
        return forked;
      },
      deleteSession: async (sessionId) => {
        clientCalls.del.push(sessionId);
        return true;
      },
      resumeSession: async (metadata, options) => {
        clientCalls.resume.push({ sessionId: metadata.sessionId, options });
        return {};
      },
      setSessionAdditionalDirectories: (sessionId, dirs) => {
        clientCalls.setDirs.push({ sessionId, dirs });
      },
    });

    const agent = buildInstalledV2Agent();
    const adapter = new AcpBackendAdapter({
      acpAgentStore: createInMemoryAgentStore([agent]),
      acpSessionStore: store,
      acpRolloutStore: {
        appendUpdate: () => undefined,
        readReplay: () => emptyReplay(),
        readUpdates: () => [],
        deleteSession: (backendId, sessionId) => {
          rolloutDeleted.push({ backendId, sessionId });
        },
      },
      captureStores: [],
      createAcpClient: () => makeFakeClient(),
      discoverLocalAcpAgents: async () => [buildInstalledV2Agent()],
      emit: async () => undefined,
      handleServerRequest: async () => ({ decision: "approve" }),
    });

    const client = await adapter.getClient("acp:kimi");
    await client.startSession({
      cwd: "/repo/primary",
      executionMode: "default",
      title: "Main thread",
    });

    await adapter.syncSessionAdditionalDirectories("acp:kimi", "sess-main", [
      "/repo/primary",
      "/repo/extra-a",
      "/repo/extra-b",
      "/repo/extra-a",
    ]);
    expect(store.getSession("acp:kimi", "sess-main")?.additionalDirectories).toEqual([
      "/repo/extra-a",
      "/repo/extra-b",
    ]);
    expect(clientCalls.setDirs).toEqual([
      { sessionId: "sess-main", dirs: ["/repo/extra-a", "/repo/extra-b"] },
    ]);

    // Resume passes persisted additionalDirectories even after client restart.
    await adapter.resumeSession("acp:kimi", "sess-main");
    expect(clientCalls.resume).toEqual([
      {
        sessionId: "sess-main",
        options: { additionalDirectories: ["/repo/extra-a", "/repo/extra-b"] },
      },
    ]);

    const forked = await adapter.forkSession({
      backend: "acp:kimi",
      sourceThreadId: "sess-main",
    });
    expect(forked.sessionId).toBe("sess-forked");
    expect(clientCalls.fork).toEqual([
      expect.objectContaining({
        sessionId: "sess-main",
        cwd: "/repo/primary",
        additionalDirectories: ["/repo/extra-a", "/repo/extra-b"],
      }),
    ]);

    await adapter.deleteSession("acp:kimi", "sess-forked");
    expect(clientCalls.del).toEqual(["sess-forked"]);
    expect(rolloutDeleted).toEqual([{ backendId: "acp:kimi", sessionId: "sess-forked" }]);
    expect(store.getSession("acp:kimi", "sess-forked")).toBeUndefined();
  });

  it("syncs remaining additionalDirectories on detachOwnedThreadDirectory", async () => {
    const primary: LinkedDirectorySummary = {
      id: "dir-primary",
      kind: "local",
      label: "primary",
      path: "/repo/primary",
    };
    const extraA: LinkedDirectorySummary = {
      id: "dir-extra-a",
      kind: "local",
      label: "extra-a",
      path: "/repo/extra-a",
    };
    const extraB: LinkedDirectorySummary = {
      id: "dir-extra-b",
      kind: "local",
      label: "extra-b",
      path: "/repo/extra-b",
    };
    const thread: AppServerThreadSummary = {
      id: "sess-1",
      source: "acp:kimi",
      title: "Thread",
      titleSource: "explicit",
      projectKey: "/repo/primary",
      createdAt: 1,
      updatedAt: 1,
      linkedDirectories: [primary],
    };
    const syncThreadAdditionalDirectories = vi.fn(async () => undefined);
    const publishLocalEvent = vi.fn(async () => undefined);

    const result = await detachOwnedThreadDirectory(
      { backend: "acp:kimi", threadId: "sess-1", directory: extraA },
      {
        overlayStore: {
          getThreadOverlayState: async () => ({
            backend: "acp:kimi",
            threadId: "sess-1",
            executionMode: "default",
            extraLinkedDirectories: [extraA, extraB],
          }),
          removeLinkedDirectory: async () => ({
            backend: "acp:kimi",
            threadId: "sess-1",
            executionMode: "default",
            extraLinkedDirectories: [extraB],
          }),
        },
        registry: {
          listThreads: async () => [thread],
          publishLocalEvent,
          syncThreadAdditionalDirectories,
        },
      },
    );

    expect(result.ok).toBe(true);
    expect(syncThreadAdditionalDirectories).toHaveBeenCalledWith({
      backend: "acp:kimi",
      threadId: "sess-1",
      directories: [extraB],
    });
  });

  it("covers session/request_permission, fs/write_text_file, and terminal/create in isAcpPermissionRequest while excluding plan exit and elicitations", () => {
    const base = { threadId: "t1", requestId: "r1" };
    const cases: Array<{ request: AppServerPendingRequestNotification; expected: boolean }> = [
      {
        request: {
          method: "item/commandExecution/requestApproval",
          params: { ...base, acpMethod: "session/request_permission" },
        },
        expected: true,
      },
      {
        request: {
          method: "item/fileChange/requestApproval",
          params: { ...base, acpMethod: "fs/write_text_file" },
        },
        expected: true,
      },
      {
        request: {
          method: "item/commandExecution/requestApproval",
          params: { ...base, acpMethod: "terminal/create" },
        },
        expected: true,
      },
      {
        request: {
          method: "item/commandExecution/requestApproval",
          params: { ...base, acpMethod: "_x.ai/exit_plan_mode" },
        },
        expected: false,
      },
      {
        request: {
          method: "item/fileChange/requestApproval",
          params: { ...base, acpMethod: "session/request_permission" },
        },
        expected: false,
      },
      {
        request: {
          method: "mcpServer/elicitation/request",
          params: {
            ...base,
            turnId: null,
            serverName: "kimi",
            mode: "url",
            message: "Authorize",
            url: "https://example.com",
            _meta: null,
          },
        },
        expected: false,
      },
    ];

    for (const testCase of cases) {
      expect(isAcpPermissionRequest(testCase.request)).toBe(testCase.expected);
    }
  });
});
