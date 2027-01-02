import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import type {
  AcpBackendId,
  AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  AcpBackendAdapter,
  type AcpSessionMetadata,
} from "../app-server/acp-backend-adapter";
import { createDesktopBackendRegistry, registryModules } from "../app-server/backend-registry-wiring";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import * as appState from "../state/app-state";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const ACP_BACKENDS: readonly AcpBackendId[] = [
  "acp:grok",
  "acp:antigravity",
  "acp:opencode",
  "acp:gemini",
];

function installedAgentFor(backendId: AcpBackendId): AcpInstalledAgentRecord {
  const registryId = backendId.slice("acp:".length);
  return {
    backendId,
    registryId,
    name: `${registryId} agent`,
    version: "1.0.70",
    distributionKind: "local",
    distributionSource: registryId,
    installStatus: "installed",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    allowlistRuleId: `local-${registryId}-cli`,
    installedAt: 1_000,
    updatedAt: 1_000,
    launchDescriptor: {
      backendId,
      registryId,
      command: `/tmp/acp/${registryId}/bin`,
      args: ["acp"],
      env: {},
      distributionKind: "local",
    },
    runtimeCapabilities: {
      schemaVersion: 1,
      status: "discovered",
      agentCapabilities: {
        loadSession: true,
        sessionHistoryReplay: true,
      },
    },
  };
}

function sessionFor(backendId: AcpBackendId, sessionId: string): AcpSessionMetadata {
  return {
    backendId,
    sessionId,
    title: "GPUI subsecond hot reload",
    cwd: "/tmp/project",
    executionMode: "default",
    createdAt: 1_000,
    updatedAt: 2_000,
    status: "idle",
    hasConversationHistory: true,
  };
}

function replayWithMessage(id: string, text: string): AppServerThreadReplay {
  return {
    entries: [
      {
        type: "message",
        id,
        role: "assistant",
        phase: "final",
        text,
      },
    ],
    messages: [
      {
        id,
        role: "assistant",
        text,
      },
    ],
    lastAssistantMessage: text,
    pagination: { supportsPagination: false, hasPreviousPage: false },
    threadStatus: "idle",
  };
}

function emptyReplay(): AppServerThreadReplay {
  return {
    entries: [],
    messages: [],
    pagination: { supportsPagination: false, hasPreviousPage: false },
    threadStatus: "idle",
  };
}

describe("ACP passive reads never wake cold providers", () => {
  it("never spawns a client or invokes session/load when allowProviderWake is false", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...ACP_BACKENDS),
        fc.constantFrom("no-client" as const, "cold-client" as const, "warm-client" as const),
        fc.boolean(),
        async (backendId, clientState, hasLocalRollout) => {
          const sessionId = `session-${backendId}-${clientState}`;
          const agent = installedAgentFor(backendId);
          const session = sessionFor(backendId, sessionId);
          const rolloutReplay = hasLocalRollout
            ? replayWithMessage("rollout-msg", "Saved rollout reply")
            : emptyReplay();
          const memoryReplay = replayWithMessage("memory-msg", "Warm in-memory reply");
          const providerReplay = replayWithMessage("provider-msg", "Loaded from provider");

          const loadSession = vi.fn(async () => providerReplay);
          const refreshSession = vi.fn(async () => undefined);
          const readClientReplay = vi.fn(() =>
            clientState === "warm-client" ? memoryReplay : emptyReplay(),
          );
          const createAcpClient = vi.fn(() => ({
            initialize: vi.fn(async () => undefined),
            loadSession,
            refreshSession,
            readReplay: readClientReplay,
            supportsSessionLoad: () => true,
            dispose: vi.fn(async () => undefined),
          }) as never);

          const adapter = new AcpBackendAdapter({
            acpAgentStore: {
              getInstalledAgent: (id) => (id === backendId ? agent : undefined),
              listInstalledAgents: () => [agent],
              upsertInstalledAgent: vi.fn(),
            },
            acpRolloutStore: {
              appendUpdate: vi.fn(),
              readUpdates: vi.fn(() => []),
              readReplay: vi.fn(() => rolloutReplay),
            },
            acpSessionStore: {
              listSessions: () => [session],
              getSession: (b, id) => (b === backendId && id === sessionId ? session : undefined),
              upsertSession: vi.fn(),
            },
            captureStores: [],
            discoverLocalAcpAgents: async () => [],
            createAcpClient,
            emit: async () => {},
            handleServerRequest: async () => ({ decision: "accept" }),
          });

          try {
            if (clientState !== "no-client") {
              await adapter.getClient(backendId);
              createAcpClient.mockClear();
            }

            const passive = await adapter.readReplay(backendId, sessionId, {
              allowProviderWake: false,
            });
            expect(createAcpClient).not.toHaveBeenCalled();
            expect(loadSession).not.toHaveBeenCalled();
            if (clientState === "warm-client") {
              expect(passive.lastAssistantMessage).toBe("Warm in-memory reply");
            } else if (hasLocalRollout) {
              expect(passive.lastAssistantMessage).toBe("Saved rollout reply");
            } else {
              expect(passive.entries).toEqual([]);
            }

            // Explicit (non-passive) reads still load cold sessions from the provider.
            if (clientState !== "warm-client") {
              const active = await adapter.readReplay(backendId, sessionId);
              expect(loadSession).toHaveBeenCalledTimes(1);
              expect(active.lastAssistantMessage).toBe("Loaded from provider");
            }
          } finally {
            await adapter.close();
          }
        },
      ),
      {
        numRuns: 5,
        examples: [
          ["acp:grok", "cold-client", true],
          ["acp:grok", "no-client", true],
          ["acp:antigravity", "no-client", false],
          ["acp:opencode", "warm-client", true],
        ],
      },
    );
  });
});

describe("DesktopBackendRegistry passive ACP reads never wake providers", () => {
  let db: StateDb;
  let tempDir: string;

  beforeEach(() => {
    const fixture = createTempStateDb("acp-passive-read-");
    tempDir = fixture.tempDir;
    db = StateDb.open(fixture.dbPath);
    vi.spyOn(appState, "getAppStateDb").mockReturnValue(db);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    removeTempStateDbDir(tempDir);
  });

  it("keeps metadata-only reads, content search, and dreaming passive for unloaded ACP threads", async () => {
    const backendId: AcpBackendId = "acp:grok";
    const sessionId = "01a286a5-3c61-7e83-9890-8b8a3f490195";
    const agent = installedAgentFor(backendId);
    const session = sessionFor(backendId, sessionId);
    const rolloutReplay = replayWithMessage("rollout-1", "GPUI subsecond hot reload feasibility");

    const loadSession = vi.fn(async () => replayWithMessage("provider-1", "Woke Grok"));
    const createAcpClient = vi.fn(() => ({
      initialize: vi.fn(async () => undefined),
      loadSession,
      refreshSession: vi.fn(async () => undefined),
      readReplay: vi.fn(() => emptyReplay()),
      supportsSessionLoad: () => true,
      dispose: vi.fn(async () => undefined),
    }) as never);

    const store = new SqliteOverlayStore(db);
    const stubCodexClient = {
      close: async () => {},
      getInitializeResult: async () => ({ methods: ["thread/read", "thread/list"] }),
      listNativeSubAgentThreads: async () => [],
      listThreads: vi.fn(async () => []),
      onNotification: () => () => {},
      onPendingRequest: () => () => {},
      readThread: vi.fn(async () => emptyReplay()),
    };
    const registry = createDesktopBackendRegistry({
      codexClient: stubCodexClient as never,
      overlayStore: store,
      messagingStore: null,
      acpAgentStore: {
        getInstalledAgent: (id) => (id === backendId ? agent : undefined),
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpRolloutStore: {
        appendUpdate: vi.fn(),
        readUpdates: vi.fn(() => []),
        readReplay: vi.fn(() => rolloutReplay),
      },
      acpSessionStore: {
        listSessions: () => [session],
        getSession: (b, id) => (b === backendId && id === sessionId ? session : undefined),
        upsertSession: vi.fn(),
      },
      createAcpClient,
    });
    registryModules(registry).threadInspectionTools.threadInspectionSearchService = undefined;

    try {
      // 1. Metadata-only read (includeTurns: false), e.g., messaging status check.
      const statusRead = await registry.readThread({
        backend: backendId,
        threadId: sessionId,
        includeTurns: false,
        limit: 0,
      });
      expect(statusRead.threadStatus).toBe("idle");
      expect(createAcpClient).not.toHaveBeenCalled();
      expect(loadSession).not.toHaveBeenCalled();

      // 2. Explicit passive read (allowProviderWake: false).
      const passiveRead = await registry.readThread({
        backend: backendId,
        threadId: sessionId,
        allowProviderWake: false,
      });
      expect(passiveRead.replay.lastAssistantMessage).toBe("GPUI subsecond hot reload feasibility");
      expect(createAcpClient).not.toHaveBeenCalled();
      expect(loadSession).not.toHaveBeenCalled();

      // 3. Content search scans rollout without waking Grok.
      const searchResult = await registry.ownerContentSearch.run(
        { searchId: "search-1", request: { query: "subsecond", filters: { backend: backendId } } },
        { requesterInstanceId: "viewer" },
      );
      expect(searchResult.results.map((hit) => hit.threadId)).toEqual([sessionId]);
      expect(createAcpClient).not.toHaveBeenCalled();
      expect(loadSession).not.toHaveBeenCalled();

      // 4. Dreaming sampling scans without waking Grok.
      const dreamingEntries = await registry.readDreamingEntries({
        backend: backendId,
        threadId: sessionId,
      });
      expect(dreamingEntries).toHaveLength(1);
      expect(createAcpClient).not.toHaveBeenCalled();
      expect(loadSession).not.toHaveBeenCalled();

      // 5. Explicit user open still wakes the provider when requested.
      const opened = await registry.readThread({
        backend: backendId,
        threadId: sessionId,
      });
      expect(createAcpClient).toHaveBeenCalledTimes(1);
      expect(loadSession).toHaveBeenCalledTimes(1);
      expect(opened.replay.lastAssistantMessage).toBe("Woke Grok");
    } finally {
      await registry.close();
    }
  });
});
