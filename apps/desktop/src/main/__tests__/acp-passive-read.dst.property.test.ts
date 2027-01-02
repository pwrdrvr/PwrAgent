import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type {
  AcpBackendId,
  AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import {
  AcpBackendAdapter,
  type AcpSessionMetadata,
} from "../app-server/acp-backend-adapter";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const ACP_BACKENDS: readonly AcpBackendId[] = [
  "acp:grok",
  "acp:antigravity",
  "acp:opencode",
];

function buildAgent(backendId: AcpBackendId): AcpInstalledAgentRecord {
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

function buildSession(
  backendId: AcpBackendId,
  sessionId: string,
  overrides: Partial<AcpSessionMetadata> = {},
): AcpSessionMetadata {
  return {
    backendId,
    sessionId,
    title: `Thread ${sessionId}`,
    cwd: "/tmp/project",
    executionMode: "default",
    createdAt: 1_000,
    updatedAt: 2_000,
    status: "idle",
    hasConversationHistory: true,
    ...overrides,
  };
}

function replayWith(id: string, text: string): AppServerThreadReplay {
  return {
    entries: [{ type: "message", id, role: "assistant", phase: "final", text }],
    messages: [{ id, role: "assistant", text }],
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

type DstOp =
  | { kind: "activeOpen"; sessionId: "session-a" | "session-b" }
  | { kind: "passiveRead"; sessionId: "session-a" | "session-b"; includeTurns: boolean };

const arbDstOp: fc.Arbitrary<DstOp> = fc.oneof(
  fc.record({
    kind: fc.constant("activeOpen" as const),
    sessionId: fc.constantFrom("session-a" as const, "session-b" as const),
  }),
  fc.record({
    kind: fc.constant("passiveRead" as const),
    sessionId: fc.constantFrom("session-a" as const, "session-b" as const),
    includeTurns: fc.boolean(),
  }),
);

describe("ACP passive-read DST and scaling audit", () => {
  it("does not block passive reads behind an unrelated in-flight ACP client initialize()", async () => {
    const backendId: AcpBackendId = "acp:grok";
    const agent = buildAgent(backendId);
    const sessionA = buildSession(backendId, "session-a");
    const sessionB = buildSession(backendId, "session-b");
    const initStarted = Promise.withResolvers<void>();
    const initGate = Promise.withResolvers<void>();
    const loadSession = vi.fn(async (session: AcpSessionMetadata) =>
      replayWith(`provider-${session.sessionId}`, `Loaded ${session.sessionId}`),
    );
    const createAcpClient = vi.fn(() => ({
      initialize: vi.fn(async () => {
        initStarted.resolve();
        await initGate.promise;
      }),
      loadSession,
      refreshSession: vi.fn(async () => undefined),
      readReplay: vi.fn(() => emptyReplay()),
      supportsSessionLoad: () => true,
      dispose: vi.fn(async () => undefined),
    }) as never);

    const rolloutReadReplay = vi.fn(({ sessionId }: { sessionId: string }) =>
      replayWith(`rollout-${sessionId}`, `Rollout ${sessionId}`),
    );

    const adapter = new AcpBackendAdapter({
      acpAgentStore: {
        getInstalledAgent: (id) => (id === backendId ? agent : undefined),
        listInstalledAgents: () => [agent],
        upsertInstalledAgent: vi.fn(),
      },
      acpRolloutStore: {
        appendUpdate: vi.fn(),
        readUpdates: vi.fn(() => []),
        readReplay: rolloutReadReplay,
      },
      acpSessionStore: {
        listSessions: () => [sessionA, sessionB],
        getSession: (b, id) =>
          b !== backendId ? undefined : id === "session-a" ? sessionA : id === "session-b" ? sessionB : undefined,
        upsertSession: vi.fn(),
      },
      captureStores: [],
      discoverLocalAcpAgents: async () => [],
      createAcpClient,
      emit: async () => {},
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    try {
      // Session A begins spawning/initializing the ACP client and stalls in initialize().
      const activeOpen = adapter.readReplay(backendId, "session-a");
      await initStarted.promise;
      expect(createAcpClient).toHaveBeenCalledTimes(1);

      // A passive read for session B must settle without waiting for session A's initialize().
      let passiveSettled = false;
      const passiveRead = adapter
        .readReplay(backendId, "session-b", { allowProviderWake: false })
        .then((result) => {
          passiveSettled = true;
          return result;
        });

      for (let tick = 0; tick < 5 && !passiveSettled; tick += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(passiveSettled).toBe(true);
      await expect(passiveRead).resolves.toMatchObject({
        lastAssistantMessage: "Rollout session-b",
      });
      expect(loadSession).not.toHaveBeenCalled();

      // Unblock initialize() so session A completes cleanly.
      initGate.resolve();
      await expect(activeOpen).resolves.toMatchObject({
        lastAssistantMessage: "Loaded session-a",
      });
      expect(loadSession).toHaveBeenCalledTimes(1);
      expect(loadSession).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "session-a" }));
    } finally {
      initGate.resolve();
      await adapter.close();
    }
  });

  it("does not block passive reads behind an in-flight session/load on an already-initialized client", async () => {
    const backendId: AcpBackendId = "acp:grok";
    const agent = buildAgent(backendId);
    const sessionA = buildSession(backendId, "session-a");
    const loadStarted = Promise.withResolvers<void>();
    const loadGate = Promise.withResolvers<void>();
    let loadingA = false;
    const waitForSessionLoad = vi.fn(async () => {
      if (loadingA) await loadGate.promise;
    });
    const loadSession = vi.fn(async () => {
      loadingA = true;
      loadStarted.resolve();
      try {
        await loadGate.promise;
        return replayWith("provider-session-a", "Full loaded session-a");
      } finally {
        loadingA = false;
      }
    });
    const createAcpClient = vi.fn(() => ({
      initialize: vi.fn(async () => undefined),
      loadSession,
      isSessionLoading: (id: string) => id === "session-a" && loadingA,
      waitForSessionLoad,
      refreshSession: vi.fn(async () => undefined),
      // Simulate a partially populated normalizer while session/load is still in flight.
      readReplay: vi.fn(() =>
        loadingA ? replayWith("partial-session-a", "Partial mid-load entry") : emptyReplay(),
      ),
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
        readReplay: vi.fn(() => replayWith("rollout-session-a", "Complete rollout session-a")),
      },
      acpSessionStore: {
        listSessions: () => [sessionA],
        getSession: (b, id) => (b === backendId && id === "session-a" ? sessionA : undefined),
        upsertSession: vi.fn(),
      },
      captureStores: [],
      discoverLocalAcpAgents: async () => [],
      createAcpClient,
      emit: async () => {},
      handleServerRequest: async () => ({ decision: "accept" }),
    });

    try {
      // Pre-initialize the client (simulating another session already having started Grok).
      await adapter.getClient(backendId);

      // An explicit open begins session/load and stalls (e.g. awaiting folder trust).
      const activeOpen = adapter.readReplay(backendId, "session-a");
      await loadStarted.promise;

      // A passive read for session-a must settle immediately from local rollout,
      // never waiting on waitForSessionLoad and never returning partial normalizer rows.
      let passiveSettled = false;
      const passiveRead = adapter
        .readReplay(backendId, "session-a", { allowProviderWake: false })
        .then((result) => {
          passiveSettled = true;
          return result;
        });

      for (let tick = 0; tick < 5 && !passiveSettled; tick += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      expect(passiveSettled).toBe(true);
      await expect(passiveRead).resolves.toMatchObject({
        lastAssistantMessage: "Complete rollout session-a",
      });
      expect(waitForSessionLoad).toHaveBeenCalledTimes(1); // Only the active open checked it.

      loadGate.resolve();
      await expect(activeOpen).resolves.toMatchObject({
        lastAssistantMessage: "Full loaded session-a",
      });
    } finally {
      loadGate.resolve();
      await adapter.close();
    }
  });

  it("preserves passive no-wake invariants across arbitrary fc.scheduler async interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...ACP_BACKENDS),
        fc.array(arbDstOp, { minLength: 2, maxLength: 10, size: "max" }),
        fc.scheduler(),
        async (backendId, ops, scheduler) => {
          const agent = buildAgent(backendId);
          const sessions = new Map<string, AcpSessionMetadata>([
            ["session-a", buildSession(backendId, "session-a")],
            ["session-b", buildSession(backendId, "session-b")],
          ]);
          const warmReplays = new Map<string, AppServerThreadReplay>();
          const loadedSessionIds = new Set<string>();
          const activeRequestedIds = new Set<string>();
          const inFlightLoads = new Map<string, Promise<void>>();

          const loadSession = vi.fn(async (session: AcpSessionMetadata) => {
            const p = scheduler.schedule(Promise.resolve(), `loadSession:${session.sessionId}`).then(() => {
              loadedSessionIds.add(session.sessionId);
              const replay = replayWith(`provider-${session.sessionId}`, `Loaded ${session.sessionId}`);
              warmReplays.set(session.sessionId, replay);
              return replay;
            });
            inFlightLoads.set(session.sessionId, p.then(() => undefined));
            try {
              return await p;
            } finally {
              inFlightLoads.delete(session.sessionId);
            }
          });
          const createAcpClient = vi.fn(() => ({
            initialize: vi.fn(async () => {
              await scheduler.schedule(Promise.resolve(), `initialize:${backendId}`);
            }),
            loadSession,
            isSessionLoading: (sessionId: string) => inFlightLoads.has(sessionId),
            waitForSessionLoad: async (sessionId: string) => {
              await inFlightLoads.get(sessionId);
            },
            refreshSession: vi.fn(async () => undefined),
            readReplay: vi.fn((sessionId: string) => warmReplays.get(sessionId) ?? emptyReplay()),
            ownsSession: (sessionId: string) => warmReplays.has(sessionId),
            supportsSessionLoad: () => true,
            dispose: vi.fn(async () => undefined),
          }) as never);

          const rolloutReadReplay = vi.fn(({ sessionId }: { sessionId: string }) =>
            replayWith(`rollout-${sessionId}`, `Rollout ${sessionId}`),
          );

          const adapter = new AcpBackendAdapter({
            acpAgentStore: {
              getInstalledAgent: (id) => (id === backendId ? agent : undefined),
              listInstalledAgents: () => [agent],
              upsertInstalledAgent: vi.fn(),
            },
            acpRolloutStore: {
              appendUpdate: vi.fn(),
              readUpdates: vi.fn(() => []),
              readReplay: rolloutReadReplay,
            },
            acpSessionStore: {
              listSessions: () => [...sessions.values()],
              getSession: (b, id) => (b === backendId ? sessions.get(id) : undefined),
              upsertSession: vi.fn(),
            },
            captureStores: [],
            discoverLocalAcpAgents: async () => [],
            createAcpClient,
            emit: async () => {},
            handleServerRequest: async () => ({ decision: "accept" }),
          });

          try {
            let completed = 0;
            const tasks = ops.map((op) => {
              if (op.kind === "activeOpen") {
                activeRequestedIds.add(op.sessionId);
                return adapter.readReplay(backendId, op.sessionId).finally(() => {
                  completed += 1;
                });
              }
              return adapter
                .readReplay(backendId, op.sessionId, {
                  allowProviderWake: false,
                  includeTurns: op.includeTurns,
                })
                .finally(() => {
                  completed += 1;
                });
            });

            await drainSchedulerUntil(scheduler, () => completed === tasks.length);
            await Promise.all(tasks);

            // Invariant 1: No session that only received passive reads may ever be passed to loadSession.
            for (const loadedId of loadedSessionIds) {
              expect(activeRequestedIds.has(loadedId)).toBe(true);
            }
            // Invariant 2: If no active open occurred at all, no ACP client may be created.
            if (activeRequestedIds.size === 0) {
              expect(createAcpClient).not.toHaveBeenCalled();
            }
          } finally {
            await adapter.close();
          }
        },
      ),
      {
        numRuns: dstRunCount(12),
      },
    );
  });

  it("keeps metadata-only (includeTurns: false) passive reads O(1) with zero rollout parsing across N cold and archived threads", async () => {
    for (const threadCount of [10, 20, 40]) {
      const backendId: AcpBackendId = "acp:grok";
      const agent = buildAgent(backendId);
      const sessions = new Map<string, AcpSessionMetadata>();
      for (let index = 0; index < threadCount; index += 1) {
        const id = `thread-${index}`;
        sessions.set(
          id,
          buildSession(backendId, id, index % 4 === 0 ? { archivedAt: 1_500 } : {}),
        );
      }
      const rolloutReadReplay = vi.fn(({ sessionId }: { sessionId: string }) =>
        replayWith(`rollout-${sessionId}`, `Rollout ${sessionId}`),
      );
      const archiveReadReplay = vi.fn(async ({ sessionId }: { sessionId: string }) =>
        replayWith(`archive-${sessionId}`, `Archive ${sessionId}`),
      );
      const createAcpClient = vi.fn(() => {
        throw new Error("metadata-only passive read must never spawn an ACP client");
      });

      const adapter = new AcpBackendAdapter({
        acpAgentStore: {
          getInstalledAgent: (id) => (id === backendId ? agent : undefined),
          listInstalledAgents: () => [agent],
          upsertInstalledAgent: vi.fn(),
        },
        acpRolloutStore: {
          appendUpdate: vi.fn(),
          readUpdates: vi.fn(() => []),
          readReplay: rolloutReadReplay,
          readArchiveReplay: archiveReadReplay,
        },
        acpSessionStore: {
          listSessions: () => [...sessions.values()],
          getSession: (b, id) => (b === backendId ? sessions.get(id) : undefined),
          upsertSession: vi.fn(),
        },
        captureStores: [],
        discoverLocalAcpAgents: async () => [],
        createAcpClient,
        emit: async () => {},
        handleServerRequest: async () => ({ decision: "accept" }),
      });

      try {
        for (const id of sessions.keys()) {
          const replay = await adapter.readReplay(backendId, id, {
            allowProviderWake: false,
            includeTurns: false,
          });
          expect(replay.threadStatus).toBe("idle");
          expect(replay.entries).toEqual([]);
        }
        // Scaling contract: 0 rollout/archive parses across N = 10, 20, 40 threads.
        expect(rolloutReadReplay).toHaveBeenCalledTimes(0);
        expect(archiveReadReplay).toHaveBeenCalledTimes(0);
        expect(createAcpClient).toHaveBeenCalledTimes(0);
      } finally {
        await adapter.close();
      }
    }
  });
});
