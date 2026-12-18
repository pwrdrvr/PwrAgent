import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Query, SDKMessage, SessionMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AppServerBackendKind,
  AppServerThreadReasoningEntry,
  AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { ClaudeBackend } from "../claude/claude-backend";
import { CLAUDE_REDACTED_THINKING_SUMMARY } from "../claude/claude-reasoning";
import { ClaudeSessionStore } from "../claude/claude-session-store";
import {
  readThreadForPeer,
} from "../federation/federation-owner-thread-reads";
import {
  materializeFederationThreadRead,
  projectFederationThreadRead,
  type FederationThreadReadResponse,
} from "../federation/federation-thread-read";
import {
  resetDesktopOverlayStoreForTests,
  setDesktopOverlayStoreForTests,
} from "../storage/desktop-overlay-store";
import * as appState from "../state/app-state";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

let db: StateDb;
let tempDir: string;

beforeEach(() => {
  const fixture = createTempStateDb("deferred-reasoning-");
  tempDir = fixture.tempDir;
  db = StateDb.open(fixture.dbPath);
  vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
});

afterEach(() => {
  resetDesktopOverlayStoreForTests();
  vi.restoreAllMocks();
  db.close();
  removeTempStateDbDir(tempDir);
});

function buildReasoningEntry(params: {
  id: string;
  turnId: string;
  summary: string[];
  content: string[];
}): AppServerThreadReasoningEntry {
  return {
    type: "reasoning",
    id: params.id,
    createdAt: 1_000,
    completedAt: 3_400,
    durationMs: 2_400,
    status: "completed",
    summary: params.summary,
    content: params.content,
    turn: {
      id: params.turnId,
      status: "completed",
      startedAt: 1_000,
      completedAt: 4_000,
      durationMs: 3_000,
    },
  };
}

function buildReplay(entries: AppServerThreadReplay["entries"]): AppServerThreadReplay {
  return {
    entries,
    messages: [],
    pagination: { supportsPagination: true, hasPreviousPage: false },
    threadStatus: "idle",
  };
}

function buildStubCodexClient(overrides: Record<string, unknown> = {}) {
  return {
    close: vi.fn(async () => undefined),
    getStatus: vi.fn(() => "running"),
    listThreads: vi.fn(async () => []),
    onNotification: vi.fn(() => () => undefined),
    onServerRequest: vi.fn(() => () => undefined),
    onStatusChange: vi.fn(() => () => undefined),
    readThread: vi.fn(async () => buildReplay([])),
    ...overrides,
  };
}

function stableWireSize(wireFrame: FederationThreadReadResponse): number {
  return Buffer.byteLength(JSON.stringify({
    ...wireFrame,
    fetchedAt: undefined,
    readDurationMs: undefined,
  }), "utf8");
}

describe("deferred reasoning body loading over local IPC and Federation", () => {
  it.each([
    { field: "readDurationMs", timing: { readDurationMs: 12 } },
    { field: "fetchedAt", timing: { fetchedAt: 1_000 } },
  ])("keeps the wire size stable when $field gains a digit", ({ timing }) => {
    const wireFrame = projectFederationThreadRead({
      backend: "codex",
      threadId: "thread-codex-1",
      replay: buildReplay([]),
      fetchedAt: 999,
      readDurationMs: 3,
    });

    expect(stableWireSize({ ...wireFrame, ...timing })).toBe(stableWireSize(wireFrame));
  });

  it("defers Codex reasoning on Federation transcript reads and hydrates via single-turn readThreadTurn without full-thread reads", async () => {
    const store = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(store);

    const makeReplay = (repeatCount: number) => {
      const body = `Step 1: Checking Codex turn state.\n${"Detailed reasoning trace.\n".repeat(repeatCount)}`;
      const reasoning = buildReasoningEntry({
        id: "reason-codex-1",
        turnId: "turn-codex-1",
        summary: ["Verified Codex diff state."],
        content: [body],
      });
      return {
        body,
        reasoning,
        replay: buildReplay([
          {
            type: "message",
            id: "user-1",
            role: "user",
            text: "Inspect this change",
            turn: reasoning.turn,
          },
          reasoning,
          {
            type: "message",
            id: "assistant-1",
            role: "assistant",
            phase: "final",
            text: "Looks good.",
            turn: reasoning.turn,
          },
        ]),
      };
    };

    let current = makeReplay(150);
    const readThreadSpy = vi.fn(async () => current.replay);
    const readThreadTurnSpy = vi.fn(async () => buildReplay([current.reasoning]));
    const codexClient = buildStubCodexClient({
      readThread: readThreadSpy,
      readThreadTurn: readThreadTurnSpy,
    });

    const registry = createDesktopBackendRegistry({
      codexClient: codexClient as never,
      overlayStore: store,
      messagingStore: null,
    });

    // Changing the deferred body size should leave the transcript page size stable.
    const wireSizes: number[] = [];
    for (const repeatCount of [150, 600, 2_400]) {
      current = makeReplay(repeatCount);
      const ownerResponse = await readThreadForPeer(registry, {
        backend: "codex",
        threadId: "thread-codex-1",
        display: { resource: "transcript", deferReasoningBodies: true },
        viewOnly: true,
      });
      const wireFrame = projectFederationThreadRead(ownerResponse);
      wireSizes.push(stableWireSize(wireFrame));
      const viewerResponse = materializeFederationThreadRead(wireFrame);
      const deferredEntry = viewerResponse.replay.entries.find((e) => e.type === "reasoning");
      expect(deferredEntry).toMatchObject({
        type: "reasoning",
        id: "reason-codex-1",
        status: "completed",
        durationMs: 2_400,
        summary: [],
        content: [],
        preview: "Verified Codex diff state.",
        bodyDeferred: true,
        bodyRef: {
          backend: "codex",
          threadId: "thread-codex-1",
          turnId: "turn-codex-1",
          entryId: "reason-codex-1",
        },
      });
    }
    expect(wireSizes[0]).toBeLessThan(3_000);
    expect(wireSizes[1]).toBe(wireSizes[0]);
    expect(wireSizes[2]).toBe(wireSizes[0]);

    // Hydrate the single reasoning entry over Federation: must hit single-turn readThreadTurn, not full readThread.
    readThreadSpy.mockClear();
    readThreadTurnSpy.mockClear();
    const hydrateOwner = await readThreadForPeer(registry, {
      backend: "codex",
      threadId: "thread-codex-1",
      display: {
        resource: "reasoning",
        reasoning: { turnId: "turn-codex-1", entryId: "reason-codex-1" },
      },
      viewOnly: true,
    });
    const hydrated = materializeFederationThreadRead(projectFederationThreadRead(hydrateOwner));
    expect(readThreadTurnSpy).toHaveBeenCalledTimes(1);
    expect(readThreadSpy).not.toHaveBeenCalled();
    expect(hydrated.replay.entries).toHaveLength(1);
    expect(hydrated.replay.entries[0]).toMatchObject({
      type: "reasoning",
      id: "reason-codex-1",
      summary: ["Verified Codex diff state."],
      content: [current.body],
    });
    expect(hydrated.replay.entries[0]).not.toHaveProperty("bodyDeferred");
    expect(hydrated.replay.entries[0]).not.toHaveProperty("bodyRef");
  });

  it.each([
    { backend: "claude" as const, threadId: "11111111-2222-4333-8444-555555555555", entryId: "reason-claude-1" },
    { backend: "acp:grok" as AppServerBackendKind, threadId: "grok-session-1", entryId: "reasoning:turn-1:0" },
  ])("defers and hydrates $backend reasoning bodies over local IPC and Federation", async ({ backend, threadId, entryId }) => {
    const store = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(store);

    const fullBody = `Checking ${backend} reasoning trace.\n${"Detailed internal step.\n".repeat(400)}`;
    const reasoning = buildReasoningEntry({
      id: entryId,
      turnId: "turn-1",
      summary: [],
      content: [fullBody],
    });
    const replay = buildReplay([
      { type: "message", id: "user-1", role: "user", text: "Explain this", turn: reasoning.turn },
      reasoning,
      { type: "message", id: "assistant-1", role: "assistant", phase: "final", text: "Done.", turn: reasoning.turn },
    ]);

    const registry = createDesktopBackendRegistry({
      codexClient: buildStubCodexClient() as never,
      overlayStore: store,
      messagingStore: null,
    });
    const internals = registry as unknown as {
      claudeBackend: { readThread: (id: string, options?: unknown) => Promise<AppServerThreadReplay> };
      acpBackend: {
        getSession: (backendId: string, sessionId: string) => unknown;
        readReplay: (backendId: string, sessionId: string) => Promise<AppServerThreadReplay>;
      };
    };
    vi.spyOn(internals.claudeBackend, "readThread").mockResolvedValue(replay);
    vi.spyOn(internals.acpBackend, "getSession").mockReturnValue({
      sessionId: threadId,
      backend,
      cwd: "/tmp/workspace",
      createdAt: "2026-04-01T10:00:00.000Z",
      updatedAt: "2026-04-01T10:01:00.000Z",
    });
    vi.spyOn(internals.acpBackend, "readReplay").mockResolvedValue(replay);

    const page = await readThreadForPeer(registry, {
      backend,
      threadId,
      display: { resource: "transcript", deferReasoningBodies: true },
      viewOnly: true,
    });
    const materializedPage = materializeFederationThreadRead(projectFederationThreadRead(page));
    const deferred = materializedPage.replay.entries.find((e) => e.type === "reasoning");
    expect(deferred).toMatchObject({
      type: "reasoning",
      id: entryId,
      summary: [],
      content: [],
      bodyDeferred: true,
      bodyRef: {
        backend,
        threadId,
        turnId: "turn-1",
        entryId,
      },
    });
    expect(deferred?.type === "reasoning" ? deferred.preview : "").toContain(`Checking ${backend} reasoning trace.`);
    expect((deferred?.type === "reasoning" ? deferred.preview?.length : 0) ?? 0).toBeLessThanOrEqual(96);
    expect(Buffer.byteLength(JSON.stringify(materializedPage), "utf8")).toBeLessThan(3_000);

    const hydratedRaw = await readThreadForPeer(registry, {
      backend,
      threadId,
      display: { resource: "reasoning", reasoning: { turnId: "turn-1", entryId } },
      viewOnly: true,
    });
    const hydrated = materializeFederationThreadRead(projectFederationThreadRead(hydratedRaw));
    expect(hydrated.replay.entries).toHaveLength(1);
    expect(hydrated.replay.entries[0]).toMatchObject({
      type: "reasoning",
      id: entryId,
      content: [fullBody],
    });
    expect(hydrated.replay.entries[0]).not.toHaveProperty("bodyDeferred");
    expect(hydrated.replay.entries[0]).not.toHaveProperty("bodyRef");

    await expect(
      registry.readThread({
        backend,
        threadId,
        display: { resource: "reasoning", reasoning: { entryId: "   " } },
      }),
    ).rejects.toThrow("Invalid reasoning detail request.");

    await expect(
      registry.readThread({
        backend,
        threadId,
        display: { resource: "reasoning", reasoning: { entryId: "missing-entry" } },
      }),
    ).rejects.toThrow("Reasoning details are no longer available. Reload the thread.");
  });

  it("defers and hydrates real ClaudeBackend thinking, redacted_thinking, and sub-agent reasoning over IPC and Federation", async () => {
    const store = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(store);
    const claudeRoot = await mkdtemp(path.join(os.tmpdir(), "pwragent-claude-deferred-"));
    const claudeStore = new ClaudeSessionStore(claudeRoot);
    const fullThinking = `Investigating Claude reasoning cache.\n${"Detailed internal step for deferral.\n".repeat(160)}`;
    const subAgentThinking = `Auditing sub-agent worktree.\n${"Sub-agent reasoning detail.\n".repeat(120)}`;
    const sdkSessionId = "5a85c1ad-85c1-4930-ae19-50f721ad13dd";
    const turnDone = Promise.withResolvers<void>();

    const claudeBackend = new ClaudeBackend({
      store: claudeStore,
      inspectInstallation: async () => ({
        available: true,
        executable: "/usr/local/bin/claude",
        version: "2.1.330",
        authStatus: "signed-in",
        authMethod: "claude-account",
      }),
      discoverModels: async () => [],
      readCatalog: async () => ({ commands: [], skills: [] }),
      readMcpServers: async () => [],
      query: () => {
        async function* stream(): AsyncGenerator<SDKMessage> {
          yield { type: "system", subtype: "init", session_id: sdkSessionId } as SDKMessage;
          yield { type: "stream_event", parent_tool_use_id: null, event: { type: "message_start", message: { id: "msg_real_1" } } } as SDKMessage;
          yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } } as SDKMessage;
          yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: fullThinking } } } as SDKMessage;
          yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 0 } } as SDKMessage;
          yield { type: "assistant", parent_tool_use_id: null, message: { id: "msg_real_1", content: [{ type: "thinking", thinking: fullThinking, signature: "sig" }] } } as SDKMessage;
          yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "opaque-encrypted-blob" } } } as SDKMessage;
          yield { type: "stream_event", parent_tool_use_id: null, event: { type: "content_block_stop", index: 1 } } as SDKMessage;
          yield { type: "assistant", parent_tool_use_id: null, message: { id: "msg_real_1", content: [{ type: "redacted_thinking", data: "opaque-encrypted-blob" }] } } as SDKMessage;
          yield { type: "assistant", parent_tool_use_id: null, message: { id: "msg_real_1", content: [{ type: "text", text: "All checked." }] } } as SDKMessage;
          yield { type: "result", subtype: "success", is_error: false, result: "All checked." } as SDKMessage;
        }
        return Object.assign(stream(), {
          close: vi.fn(),
          initializationResult: vi.fn().mockResolvedValue({ mcp_servers_applied: true }),
          supportedModels: vi.fn().mockResolvedValue([]),
          supportedCommands: vi.fn().mockResolvedValue([]),
          accountInfo: vi.fn().mockResolvedValue({}),
          setPermissionMode: vi.fn().mockResolvedValue(undefined),
          interrupt: vi.fn().mockResolvedValue(undefined),
        }) as unknown as Query;
      },
      getSubagentMessages: async (sessionId: string, agentId: string) =>
        sessionId === sdkSessionId && agentId === "agent1"
          ? [
            {
              type: "user", uuid: "u1", session_id: sessionId, parent_tool_use_id: "toolu_parent", parent_agent_id: null,
              message: { role: "user", content: "Inspect sub-agent" },
            },
            {
              type: "assistant", uuid: "a1", session_id: sessionId, parent_tool_use_id: "toolu_parent", parent_agent_id: null,
              message: { id: "sub_msg_1", role: "assistant", content: [{ type: "thinking", thinking: subAgentThinking, signature: "sig" }] },
            },
            {
              type: "assistant", uuid: "a2", session_id: sessionId, parent_tool_use_id: "toolu_parent", parent_agent_id: null,
              message: { id: "sub_msg_1", role: "assistant", content: [{ type: "text", text: "Sub-agent done." }] },
            },
          ] as SessionMessage[]
          : [],
      emit: async (event) => {
        if (event.notification.method === "turn/completed") turnDone.resolve();
      },
      request: async () => undefined,
      cancelRequest: async () => undefined,
    });

    try {
      const { threadId } = await claudeBackend.startThread({ cwd: claudeRoot, executionMode: "default" });
      const { turnId } = await claudeBackend.startTurn({ threadId, input: [{ type: "text", text: "Check reasoning" }] });
      await turnDone.promise;

      const registry = createDesktopBackendRegistry({
        codexClient: buildStubCodexClient() as never,
        overlayStore: store,
        messagingStore: null,
      });
      (registry as unknown as { claudeBackend: ClaudeBackend }).claudeBackend = claudeBackend;

      // Cold transcript read defers both thinking and redacted_thinking over Federation.
      const coldOwner = await readThreadForPeer(registry, {
        backend: "claude",
        threadId,
        display: { resource: "transcript", deferReasoningBodies: true },
        viewOnly: true,
      });
      const coldMaterialized = materializeFederationThreadRead(projectFederationThreadRead(coldOwner));
      const deferredReasonings = coldMaterialized.replay.entries.filter(
        (entry): entry is AppServerThreadReasoningEntry => entry.type === "reasoning",
      );
      expect(deferredReasonings).toHaveLength(2);
      expect(deferredReasonings[0]).toMatchObject({
        id: "reasoning:msg_real_1:0",
        status: "completed",
        summary: [],
        content: [],
        bodyDeferred: true,
        bodyRef: { backend: "claude", threadId, turnId, entryId: "reasoning:msg_real_1:0" },
      });
      expect(deferredReasonings[0]?.preview).toContain("Investigating Claude reasoning cache.");
      expect((deferredReasonings[0]?.preview?.length ?? 0)).toBeLessThanOrEqual(96);
      expect(deferredReasonings[1]).toMatchObject({
        id: "reasoning:msg_real_1:1",
        status: "completed",
        summary: [],
        content: [],
        preview: CLAUDE_REDACTED_THINKING_SUMMARY,
        bodyDeferred: true,
        bodyRef: { backend: "claude", threadId, turnId, entryId: "reasoning:msg_real_1:1" },
      });
      expect(Buffer.byteLength(JSON.stringify(coldMaterialized), "utf8")).toBeLessThan(4_000);
      expect(JSON.stringify(coldMaterialized)).not.toContain("opaque-encrypted-blob");

      // Hydrate thinking block over Federation: must use O(1) readReasoningEntry,
      // not a full-thread readThread or SQLite readThreadMessageOrigins query.
      const readThreadSpy = vi.spyOn(claudeBackend, "readThread");
      const originSqlSpy = vi.spyOn(store, "readThreadMessageOrigins");
      readThreadSpy.mockClear();
      originSqlSpy.mockClear();
      const hydratedThinking = materializeFederationThreadRead(projectFederationThreadRead(await readThreadForPeer(registry, {
        backend: "claude",
        threadId,
        display: { resource: "reasoning", reasoning: { turnId, entryId: "reasoning:msg_real_1:0" } },
        viewOnly: true,
      })));
      expect(readThreadSpy).not.toHaveBeenCalled();
      expect(originSqlSpy).not.toHaveBeenCalled();
      expect(hydratedThinking.replay.entries).toEqual([
        expect.objectContaining({
          type: "reasoning",
          id: "reasoning:msg_real_1:0",
          summary: [],
          content: [fullThinking],
        }),
      ]);
      expect(hydratedThinking.replay.entries[0]).not.toHaveProperty("bodyDeferred");

      // Hydrate redacted_thinking block over local IPC (also O(1) without full-thread read).
      const hydratedRedacted = await registry.readThread({
        backend: "claude",
        threadId,
        display: { resource: "reasoning", reasoning: { turnId, entryId: "reasoning:msg_real_1:1" } },
        viewOnly: true,
      });
      expect(readThreadSpy).not.toHaveBeenCalled();
      expect(originSqlSpy).not.toHaveBeenCalled();
      expect(hydratedRedacted.replay.entries).toEqual([
        expect.objectContaining({
          type: "reasoning",
          id: "reasoning:msg_real_1:1",
          summary: [CLAUDE_REDACTED_THINKING_SUMMARY],
          content: [],
        }),
      ]);

      // Cold sub-agent transcript read defers reasoning and hydrates by deterministic ID.
      const subAgentThreadId = `claude-subagent:${threadId}:agent1`;
      const coldSubAgent = materializeFederationThreadRead(projectFederationThreadRead(await readThreadForPeer(registry, {
        backend: "claude",
        threadId: subAgentThreadId,
        display: { resource: "transcript", deferReasoningBodies: true },
        viewOnly: true,
      })));
      const deferredSubAgentReasoning = coldSubAgent.replay.entries.find(
        (entry): entry is AppServerThreadReasoningEntry => entry.type === "reasoning",
      );
      expect(deferredSubAgentReasoning).toMatchObject({
        id: "reasoning:sub_msg_1:0",
        status: "completed",
        summary: [],
        content: [],
        bodyDeferred: true,
        bodyRef: {
          backend: "claude",
          threadId: subAgentThreadId,
          turnId: "claude-subagent",
          entryId: "reasoning:sub_msg_1:0",
        },
      });
      expect(deferredSubAgentReasoning?.preview).toContain("Auditing sub-agent worktree.");
      expect((deferredSubAgentReasoning?.preview?.length ?? 0)).toBeLessThanOrEqual(96);

      const hydratedSubAgent = materializeFederationThreadRead(projectFederationThreadRead(await readThreadForPeer(registry, {
        backend: "claude",
        threadId: subAgentThreadId,
        display: {
          resource: "reasoning",
          reasoning: { turnId: "claude-subagent", entryId: "reasoning:sub_msg_1:0" },
        },
        viewOnly: true,
      })));
      expect(hydratedSubAgent.replay.entries).toEqual([
        expect.objectContaining({
          type: "reasoning",
          id: "reasoning:sub_msg_1:0",
          summary: [],
          content: [subAgentThinking],
        }),
      ]);
    } finally {
      await claudeBackend.close();
      await rm(claudeRoot, { recursive: true, force: true });
    }
  });
});
