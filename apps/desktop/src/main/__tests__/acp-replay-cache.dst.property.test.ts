import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import fc from "fast-check";
import { beforeEach, describe, expect, it, onTestFinished } from "vitest";
import type {
  AcpBackendId,
  AppServerThreadReplay,
} from "@pwragent/shared/contracts/normalized-app-server";
import { AcpAgentClient } from "../acp/acp-client";
import type { AcpInstalledAgentRecord } from "../acp/acp-registry-types";
import { AcpRolloutStore, retainAntigravityHistoryUpdate } from "../acp/acp-rollout-store";
import { AcpSessionReplayNormalizer, inferAcpReplayTurns } from "../acp/acp-session-normalizer";
import {
  acpWorkspaceHistory,
  mergeAcpSyntheticHistory,
  prependAcpWorkspaceHistory,
} from "../acp/acp-workspace-history";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import {
  AcpBackendAdapter,
  type AcpSessionMetadata,
  type AcpSessionStoreLike,
} from "../app-server/acp-backend-adapter";
import {
  AcpReplayDiagnostics,
  acpReplayDiagnostics,
  withAcpReplayReadScope,
} from "../diagnostics/acp-replay-diagnostics";
import {
  createAcpAgentStoreMock,
  createOverlayStoreMock,
  createTestDesktopBackendRegistry,
  MockBackendClient,
} from "./helpers/backend-registry-fixture";
import {
  createSimulatedClock,
  drainSchedulerUntil,
  dstRunCount,
} from "./helpers/dst-kit";

const ANTIGRAVITY_BACKEND: AcpBackendId = "acp:antigravity";

function createAntigravityAgentRecord(): AcpInstalledAgentRecord {
  return {
    registryId: "antigravity",
    backendId: ANTIGRAVITY_BACKEND,
    name: "Antigravity",
    version: "1.6.49",
    distributionKind: "local",
    distributionSource: "antigravity-fake acp",
    installStatus: "installed",
    authStatus: "not-required",
    verificationStatus: "not-applicable",
    allowlistRuleId: "local-antigravity-cli",
    installedAt: 1000,
    updatedAt: 2000,
    launchDescriptor: {
      backendId: ANTIGRAVITY_BACKEND,
      registryId: "antigravity",
      distributionKind: "local",
      command: "antigravity-fake",
      args: ["acp"],
      env: {},
    },
    runtimeCapabilities: {
      schemaVersion: 1,
      status: "discovered",
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        sessionHistoryReplay: true,
      },
    },
  };
}

function createDstHarness(options: {
  sessionIds?: string[];
  loadHandler?: (params: Record<string, unknown>, transport: FakeAcpAgentTransport) => Promise<unknown> | unknown;
  schedulePassiveSource?: (fn: () => Promise<unknown>) => Promise<unknown>;
} = {}) {
  const sessionIds = options.sessionIds ?? ["dst-agy-1"];
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pwragent-acp-dst-"));
  const rolloutStore = new AcpRolloutStore(tempDir);
  if (options.schedulePassiveSource) {
    const origPassiveSource = rolloutStore.passiveSource.bind(rolloutStore);
    const schedule = options.schedulePassiveSource;
    rolloutStore.passiveSource = ((params, signal) =>
      schedule(() => origPassiveSource(params, signal))) as typeof rolloutStore.passiveSource;
  }

  const sessions = new Map<string, AcpSessionMetadata>(
    sessionIds.map((sessionId) => [
      `${ANTIGRAVITY_BACKEND}:${sessionId}`,
      {
        sessionId,
        backendId: ANTIGRAVITY_BACKEND,
        cwd: "/tmp/dst-workspace",
        status: "idle",
        executionMode: "default",
        title: `DST ${sessionId}`,
        titleSource: "explicit",
        createdAt: 1_000,
        updatedAt: 1_000,
        hasConversationHistory: true,
      },
    ]),
  );
  const store: AcpSessionStoreLike & {
    upsertSession: (session: AcpSessionMetadata) => void;
    deleteSession: (backendId: AcpBackendId, sessionId: string) => void;
  } = {
    getSession: (backendId, sessionId) => sessions.get(`${backendId}:${sessionId}`),
    listSessions: (backendId) =>
      [...sessions.values()].filter((session) => session.backendId === backendId),
    upsertSession: (session) => {
      sessions.set(`${session.backendId}:${session.sessionId}`, session);
    },
    deleteSession: (backendId, sessionId) => {
      sessions.delete(`${backendId}:${sessionId}`);
    },
  };

  const transports: FakeAcpAgentTransport[] = [];
  const clients: AcpAgentClient[] = [];
  const registry = createTestDesktopBackendRegistry({
    acpAgentStore: createAcpAgentStoreMock([createAntigravityAgentRecord()]),
    acpRolloutStore: rolloutStore,
    acpSessionStore: store,
    codexClient: new MockBackendClient({ threads: [] }),
    overlayStore: createOverlayStoreMock({ executionMode: "default" }),
    threadTitleGenerationService: null,
    createAcpClient: (agent) => {
      const transport = new FakeAcpAgentTransport({
        initialize: {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionHistoryReplay: true,
          },
        },
        "session/close": {},
      });
      const baseRequest = transport.request.bind(transport);
      transport.request = async (method, params, timeoutMs) => {
        if (method === "session/load") {
          if (options.loadHandler) {
            return await options.loadHandler(params ?? {}, transport);
          }
          return {};
        }
        return await baseRequest(method, params, timeoutMs);
      };
      transports.push(transport);
      const client = new AcpAgentClient({
        backendId: agent.backendId,
        store,
        transport,
        rolloutStore,
      });
      clients.push(client);
      return client;
    },
  });
  const adapter = registry["acpBackend"] as AcpBackendAdapter;

  return {
    tempDir,
    rolloutStore,
    sessions,
    adapter,
    registry,
    transports,
    clients,
    getSession: (id = sessionIds[0]!) => sessions.get(`${ANTIGRAVITY_BACKEND}:${id}`)!,
    setSession: (next: AcpSessionMetadata) => {
      adapter.upsertSession(next);
    },
    close: async () => {
      await registry.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

function uncachedOracle(
  client: AcpAgentClient,
  session: AcpSessionMetadata,
  rolloutStore: AcpRolloutStore,
): AppServerThreadReplay {
  const raw = client.readReplay(session.sessionId);
  const overlays = rolloutStore.readOverlayCut({
    backendId: session.backendId,
    sessionId: session.sessionId,
  }).overlays;
  const workspaceId = session.antigravityWorkspaceRebound
    ? (session.agentSessionId ?? session.sessionId)
    : undefined;
  const { previous } = acpWorkspaceHistory(overlays, workspaceId);
  const syntheticNormalizer = new AcpSessionReplayNormalizer({ cwd: session.cwd });
  for (const record of overlays) {
    const meta = record.update._meta as Record<string, unknown> | undefined;
    if (meta?.pwragentSynthetic !== true) continue;
    syntheticNormalizer.apply({
      sessionId: session.sessionId,
      receivedAt: record.receivedAt,
      update: record.update,
    });
  }
  return inferAcpReplayTurns(
    mergeAcpSyntheticHistory(prependAcpWorkspaceHistory(previous, raw), syntheticNormalizer.replay()),
  );
}

beforeEach(() => {
  acpReplayDiagnostics.reset();
});

describe("ACP replay cache & diagnostics DST and scaling audit", () => {
  it("DST: preserves load fencing, visibility denial, and cache-oracle parity across scheduled async interleavings", async () => {
    type Action =
      | { kind: "passiveFull" }
      | { kind: "passiveTail" }
      | { kind: "wakeFull" }
      | { kind: "syntheticOverlay"; note: string }
      | { kind: "flipHidden" }
      | { kind: "rebindCwd"; cwd: string };

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.constant({ kind: "passiveFull" as const }),
      fc.constant({ kind: "passiveTail" as const }),
      fc.constant({ kind: "wakeFull" as const }),
      fc.constantFrom("note-a", "note-b").map((note) => ({ kind: "syntheticOverlay" as const, note })),
      fc.constant({ kind: "flipHidden" as const }),
      fc.constantFrom("/tmp/dst-workspace", "/tmp/dst-workspace-2").map((cwd) => ({ kind: "rebindCwd" as const, cwd })),
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(actionArb, { minLength: 4, maxLength: 10 }),
        async (scheduler, actions) => {
          const sessionId = "dst-agy-1";
          const loadStep1 = scheduler.schedule(Promise.resolve(), "load-phase-1");
          const loadStep2 = scheduler.schedule(Promise.resolve(), "load-phase-2");
          const h = createDstHarness({
            sessionIds: [sessionId],
            schedulePassiveSource: (fn) => scheduler.schedule(fn(), "passive-source"),
            loadHandler: async (_params, transport) => {
              transport.emitSessionUpdate(sessionId, {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: "DST question" },
              });
              await loadStep1;
              transport.emitSessionUpdate(sessionId, {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "DST complete assistant answer" },
              });
              await loadStep2;
              return {};
            },
          });

          try {
            const client = (await h.adapter.getClient(ANTIGRAVITY_BACKEND)) as AcpAgentClient;
            h.rolloutStore.appendUpdate({
              backendId: ANTIGRAVITY_BACKEND,
              sessionId,
              receivedAt: 1000,
              update: retainAntigravityHistoryUpdate({
                kind: "pwragent_user_prompt",
                turnId: "dst-t1",
                prompt: "DST question",
              })!,
            });

            // Launch session/load concurrently with interleaved readers and mutations.
            let pendingCount = 1;
            const loadPromise = client.loadSession(h.getSession()).finally(() => {
              pendingCount -= 1;
            });

            const settledWakeResults: AppServerThreadReplay[] = [];
            for (const [index, action] of actions.entries()) {
              pendingCount += 1;
              const task = scheduler.schedule(Promise.resolve(), `action-${index}-${action.kind}`).then(async () => {
                if (action.kind === "passiveFull") {
                  const res = await withAcpReplayReadScope(
                    { caller: "internal-search", resource: "replay" },
                    () => h.adapter.readReplay(ANTIGRAVITY_BACKEND, sessionId, { allowProviderWake: false }),
                    { overrideCaller: true },
                  );
                  // During in-flight load, passive full read must never expose partial assistant-less provider state as cache hit.
                  if (client.isSessionLoading(sessionId)) {
                    expect(res.messages.some((m) => m.text === "DST complete assistant answer")).toBe(false);
                  }
                } else if (action.kind === "passiveTail") {
                  const wasHidden = Boolean(h.getSession().hidden);
                  const tail = await withAcpReplayReadScope(
                    { caller: "pwf3-window", resource: "window" },
                    () => h.registry.readHistoryTail({
                      backend: ANTIGRAVITY_BACKEND,
                      threadId: sessionId,
                      items: 4,
                      bytes: 4096,
                      signal: new AbortController().signal,
                    }),
                    { overrideCaller: true },
                  );
                  if (wasHidden && Boolean(h.getSession().hidden)) {
                    expect(tail).toEqual({ kind: "unavailable", reason: "denied" });
                  }
                  if (tail.kind === "page") {
                    // Never return an assistant-less cold Antigravity rollout page.
                    expect(tail.entries.some((e) => e.type === "message" && e.role === "assistant")).toBe(true);
                  }
                } else if (action.kind === "wakeFull") {
                  const replay = await withAcpReplayReadScope(
                    { caller: "renderer", resource: "transcript" },
                    () => h.adapter.readReplay(ANTIGRAVITY_BACKEND, sessionId, { allowProviderWake: true }),
                    { overrideCaller: true },
                  );
                  settledWakeResults.push(replay);
                } else if (action.kind === "syntheticOverlay") {
                  h.rolloutStore.appendUpdate({
                    backendId: ANTIGRAVITY_BACKEND,
                    sessionId,
                    receivedAt: 2000 + index,
                    update: {
                      kind: "agent_message_chunk",
                      content: { type: "text", text: action.note },
                      _meta: { pwragentSynthetic: true },
                    },
                  });
                } else if (action.kind === "flipHidden") {
                  const current = h.getSession();
                  h.setSession({ ...current, hidden: !current.hidden });
                } else if (action.kind === "rebindCwd") {
                  const current = h.getSession();
                  h.setSession({ ...current, cwd: action.cwd });
                }
              }).finally(() => {
                pendingCount -= 1;
              });
              void task;
            }

            await drainSchedulerUntil(scheduler, () => pendingCount === 0);
            await loadPromise;

            // Every wake-enabled read that settled must have observed the complete provider assistant answer.
            for (const replay of settledWakeResults) {
              expect(replay.messages.some((m) => m.text === "DST complete assistant answer")).toBe(true);
            }

            // Once settled, read 1 matches uncached oracle, and read 2 reuses cache with 0 visits.
            acpReplayDiagnostics.reset();
            const first = await h.adapter.readReplay(ANTIGRAVITY_BACKEND, sessionId);
            const second = await h.adapter.readReplay(ANTIGRAVITY_BACKEND, sessionId);
            const expected = uncachedOracle(client, h.getSession(), h.rolloutStore);
            expect(first).toEqual(expected);
            expect(second).toBe(first);
            const events = acpReplayDiagnostics.snapshot().events;
            expect(events[1]?.projectionReused).toBe(true);
            expect(events[1]?.projectionVisits).toBe(0);
          } finally {
            await h.close();
          }
        },
      ),
      { numRuns: dstRunCount(8) },
    );
  });

  it("DST: retains diagnostic events monotonically across backward and forward NTP wall-clock jumps", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            fc.record({ kind: fc.constant("record" as const) }),
            fc.record({ kind: fc.constant("advance" as const), ms: fc.integer({ min: 1, max: 30_000 }) }),
            fc.record({ kind: fc.constant("jump" as const), ms: fc.integer({ min: -300_000, max: 300_000 }) }),
          ),
          { minLength: 5, maxLength: 30 },
        ),
        (steps) => {
          const clock = createSimulatedClock(1_750_000_000_000);
          try {
            const diag = new AcpReplayDiagnostics(clock.now, clock.monotonic);
            const expectedMonotonicTimes: number[] = [];

            for (const step of steps) {
              if (step.kind === "record") {
                diag.record({
                  backend: ANTIGRAVITY_BACKEND,
                  sessionId: "clock-session",
                  route: "full-read",
                  allowProviderWake: true,
                  wakeDisposition: "warm-memory",
                  source: "memory",
                  overlayCut: "none|o0|p0",
                  overlayCount: 0,
                  projectionMode: "cache-hit",
                  projectionReused: true,
                  projectionElapsedMs: 0.05,
                  projectionVisits: 0,
                  entries: 4,
                  messages: 4,
                });
                expectedMonotonicTimes.push(clock.monotonic());
              } else if (step.kind === "advance") {
                clock.advance(step.ms);
              } else {
                clock.jump(step.ms);
              }

              const nowMono = clock.monotonic();
              const expectedRetained = expectedMonotonicTimes.filter(
                (ts) => ts >= nowMono - 120_000 && ts <= nowMono,
              ).length;
              expect(diag.snapshot().events).toHaveLength(expectedRetained);
            }
          } finally {
            clock.restore();
          }
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });

  it("Scaling: bounds projected replay cache LRU across >16 sessions and keeps rollout-backed reads O(N + R)", async () => {
    const sessionIds = Array.from({ length: 20 }, (_, i) => `lru-session-${i}`);
    const h = createDstHarness({ sessionIds });
    onTestFinished(() => h.close());
    const client = (await h.adapter.getClient(ANTIGRAVITY_BACKEND)) as AcpAgentClient;
    const transport = h.transports[0]!;

    // Seed 20 distinct sessions (> MAX_CACHED_PROJECTED_REPLAYS = 16) and read all 20 once.
    for (const id of sessionIds) {
      const normalizer = client["normalizerFor"](id);
      normalizer.recordUserPrompt({ sessionId: id, turnId: `${id}-t0`, prompt: `Prompt ${id}`, receivedAt: Date.now() });
      transport.emitSessionUpdate(id, {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `Reply ${id}` },
      });
      normalizer.recordTurnFinished(`${id}-t0`, Date.now(), "completed");
      await h.adapter.readReplay(ANTIGRAVITY_BACKEND, id);
    }

    // Internal cache stays bounded at 16, newest 16 hit, oldest 4 evicted and cleanly recomputed.
    expect(h.adapter["projectedReplayCache"].size).toBe(16);
    acpReplayDiagnostics.reset();
    const hot = await h.adapter.readReplay(ANTIGRAVITY_BACKEND, sessionIds[19]!);
    const evicted = await h.adapter.readReplay(ANTIGRAVITY_BACKEND, sessionIds[0]!);
    expect(hot.lastAssistantMessage).toBe("Reply lru-session-19");
    expect(evicted.lastAssistantMessage).toBe("Reply lru-session-0");
    expect(acpReplayDiagnostics.snapshot().events.map((e) => [e.projectionMode, e.projectionReused])).toEqual([
      ["cache-hit", true],
      ["full-infer", false],
    ]);

    // Scaling probe with persisted rollout records on disk (N = 512 / 1024 / 2048) x R = 8 readers.
    const scaleId = sessionIds[19]!;
    for (const recordCount of [512, 1024, 2048]) {
      client["deleteNormalizer"](scaleId);
      h.rolloutStore.deleteSession(ANTIGRAVITY_BACKEND, scaleId);
      const normalizer = client["normalizerFor"](scaleId);
      const lines: string[] = [];
      for (let i = 0; i < recordCount / 2; i += 1) {
        const turnId = `rollout-${recordCount}-${i}`;
        normalizer.recordUserPrompt({ sessionId: scaleId, turnId, prompt: `P${i}`, receivedAt: Date.now() });
        transport.emitSessionUpdate(scaleId, {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `R${i}` },
        });
        normalizer.recordTurnFinished(turnId, Date.now(), "completed");
        lines.push(JSON.stringify({
          type: "update",
          receivedAt: 1000 + i,
          update: { kind: "pwragent_user_prompt", turnId, prompt: `P${i}` },
        }));
      }
      // Write persisted rollout file directly so stat + overlay cut scan real on-disk records.
      const rolloutPath = h.rolloutStore["rolloutPath"](ANTIGRAVITY_BACKEND, scaleId);
      fs.mkdirSync(path.dirname(rolloutPath), { recursive: true });
      fs.writeFileSync(rolloutPath, `${lines.join("\n")}\n`, "utf8");

      acpReplayDiagnostics.reset();
      for (let reader = 0; reader < 8; reader += 1) {
        const res = await h.registry.readThread({
          backend: ANTIGRAVITY_BACKEND,
          threadId: scaleId,
          limit: 8,
          includeAccounting: false,
        });
        expect(res.replay.entries.length).toBe(16);
      }
      const events = acpReplayDiagnostics.snapshot().events;
      expect(events).toHaveLength(8);
      expect(events[0]?.projectionMode).toBe("full-infer");
      expect(events[0]?.projectionVisits).toBe(recordCount);
      for (const reused of events.slice(1)) {
        expect(reused.projectionMode).toBe("cache-hit");
        expect(reused.projectionVisits).toBe(0);
      }
      expect(events.reduce((sum, e) => sum + e.projectionVisits, 0)).toBe(recordCount);
    }
  });
});
