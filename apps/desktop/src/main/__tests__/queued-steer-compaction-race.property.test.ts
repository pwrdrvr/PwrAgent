import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import type {
  AcpBackendId,
  AppServerAvailableCommandSummary,
  AppServerBackendKind,
} from "@pwragent/shared/contracts/normalized-app-server";
import { AcpAgentClient } from "../acp/acp-client";
import { GrokTurnTargetChanged } from "../acp/grok-native-turn";
import { FakeAcpAgentTransport } from "../acp/testing/fake-acp-agent";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { createDesktopBackendRegistry, isRetryableQueuedSteerError } from "../app-server/backend-registry-wiring";
import {
  createAcpSessionStoreMock,
  createDeferred,
  createKimiAgentRecord,
  createKimiAcpRegistry,
  createOverlayStoreMock,
  discoverCodexBackendForTest,
  MockBackendClient,
  waitForCondition,
} from "./helpers/backend-registry-fixture";

vi.mock("../log", () => ({
  getMainLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

const ANTIGRAVITY: AcpBackendId = "acp:antigravity";
const GROK: AcpBackendId = "acp:grok";
const SESSION_ID = "race-session-1";
const CWD = "/Users/test/repo";

const registries: DesktopBackendRegistry[] = [];
const clients: AcpAgentClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) {
    client.dispose();
  }
  await Promise.all(registries.splice(0).map((registry) => registry.close()));
});

function sessionFixture(
  backendId: AcpBackendId,
  overrides: Partial<AcpSessionMetadata> = {},
): AcpSessionMetadata {
  return {
    backendId,
    sessionId: SESSION_ID,
    title: `${backendId} thread`,
    cwd: CWD,
    createdAt: 1000,
    updatedAt: 1000,
    executionMode: "default",
    status: "idle",
    ...overrides,
  };
}

const COMPACT_COMMANDS: AppServerAvailableCommandSummary[] = [
  { name: "compact", backend: ANTIGRAVITY, scope: "session", source: "provider" },
];

function steerableAcpAgent(backendId: typeof ANTIGRAVITY | typeof GROK): ReturnType<typeof createKimiAgentRecord> {
  const base = createKimiAgentRecord(backendId);
  const registryId = backendId === ANTIGRAVITY ? "antigravity" : "grok";
  return {
    ...base,
    registryId,
    ...(backendId === ANTIGRAVITY ? { version: "1.5.30" } : {}),
    launchDescriptor: {
      ...base.launchDescriptor!,
      backendId,
      registryId,
    },
  };
}

type RaceSpec = {
  backend: AppServerBackendKind;
  errorFactory: () => Error;
  label: string;
};

const STEER_RACE_SPECS: readonly RaceSpec[] = [
  {
    backend: ANTIGRAVITY,
    label: "antigravity-turn-finished",
    errorFactory: () => new Error("The Antigravity turn finished before steering was accepted"),
  },
  {
    backend: ANTIGRAVITY,
    label: "antigravity-active-turn-finished",
    errorFactory: () => new Error("The active Antigravity turn finished before steering was accepted"),
  },
  {
    backend: ANTIGRAVITY,
    label: "antigravity-active-turn-cancelled",
    errorFactory: () => new Error("The active Antigravity turn was cancelled before steering was accepted"),
  },
  {
    backend: ANTIGRAVITY,
    label: "antigravity-prompt-cancelling",
    errorFactory: () => new Error("the running prompt is being cancelled"),
  },
  {
    backend: ANTIGRAVITY,
    label: "antigravity-steer-in-flight",
    errorFactory: () => new Error("Another Antigravity steering request is already in flight"),
  },
  {
    backend: ANTIGRAVITY,
    label: "antigravity-compacting",
    errorFactory: () => new Error("The Antigravity turn is compacting and cannot accept steering"),
  },
  {
    backend: GROK,
    label: "grok-turn-finished-adapter",
    errorFactory: () => new Error("The Grok turn finished before steering was accepted"),
  },
  {
    backend: GROK,
    label: "grok-target-changed-error",
    errorFactory: () => new GrokTurnTargetChanged("steering was accepted"),
  },
  {
    backend: "claude",
    label: "claude-no-active-turn",
    errorFactory: () => new Error("Claude has no active turn. Queue the message instead."),
  },
  {
    backend: "claude",
    label: "claude-expected-turn-changed",
    errorFactory: () => new Error("Claude expected active turn id has changed."),
  },
  {
    backend: "claude",
    label: "claude-too-many-pending-steers",
    errorFactory: () => new Error("Claude has too many pending steer messages. Queue this message instead."),
  },
  {
    backend: "codex",
    label: "codex-no-active-turn",
    errorFactory: () => new Error("no active turn to steer"),
  },
  {
    backend: "codex",
    label: "codex-expected-turn-changed",
    errorFactory: () => new Error("expected active turn id `turn-1` but found `turn-2`"),
  },
];

async function completeTurn(
  registry: DesktopBackendRegistry,
  backend: AppServerBackendKind,
  threadId: string,
  turnId: string,
): Promise<void> {
  await registry.publishLocalEvent({
    backend,
    notification: {
      method: "turn/completed",
      params: {
        threadId,
        turnId,
        turn: { id: turnId, status: "completed", output: [] },
      },
    },
  });
}

describe("queued-steer and compaction dispatch races", () => {
  it("never enters Held state when a queued-steer races with turn completion across all steerable providers", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...STEER_RACE_SPECS),
        fc.boolean(),
        async (spec, completeBeforeThrow) => {
          const startedFollowUps: string[] = [];
          const steerCalled = createDeferred<void>();
          let registry: DesktopBackendRegistry;
          let activeTurnId = "turn-1";
          const threadId = SESSION_ID;

          if (spec.backend === ANTIGRAVITY || spec.backend === GROK) {
            const sessions = [sessionFixture(spec.backend, { status: "active" })];
            let startCount = 0;
            const fixture = createKimiAcpRegistry({
              acpBackendId: spec.backend,
              installedAgent: steerableAcpAgent(spec.backend),
              sessionId: threadId,
              sessions,
              supportsTurnSteering: true,
              startPrompt: vi.fn((params: { prompt: string; turnId?: string }) => {
                startCount += 1;
                sessions[0]!.status = "active";
                if (startCount > 1) {
                  startedFollowUps.push(params.prompt);
                }
                return { sessionId: threadId, turnId: params.turnId ?? `turn-${startCount}` };
              }),
              steerSession: vi.fn(async () => {
                steerCalled.resolve();
                if (completeBeforeThrow) {
                  sessions[0]!.status = "idle";
                  await completeTurn(registry, spec.backend, threadId, activeTurnId);
                }
                throw spec.errorFactory();
              }),
            });
            registry = fixture.registry;
            registries.push(registry);
            const first = await registry.startTurn({
              backend: spec.backend,
              threadId,
              input: [{ type: "text", text: "Initial turn" }],
            });
            activeTurnId = first.turnId;
          } else if (spec.backend === "codex") {
            const codexClient = new MockBackendClient({
              initializeResult: { methods: ["thread/resume", "turn/start", "turn/steer"] },
              threads: [{
                id: threadId,
                title: "Codex thread",
                titleSource: "fallback",
                source: "codex",
                linkedDirectories: [],
              }],
            });
            registry = createDesktopBackendRegistry({
              codexClient,
              overlayStore: createOverlayStoreMock(),
              threadTitleGenerationService: null,
            });
            registries.push(registry);
            await discoverCodexBackendForTest(registry);
            await registry.publishLocalEvent({
              backend: "codex",
              notification: {
                method: "turn/started",
                params: { threadId, turnId: activeTurnId, turn: { id: activeTurnId } },
              },
            });
            vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
              const text = params.input
                .flatMap((item) => item.type === "text" ? [item.text] : [])
                .join("\n");
              startedFollowUps.push(text);
              return { threadId, turnId: "turn-followup" };
            });
            vi.spyOn(codexClient, "steerTurn").mockImplementationOnce(async () => {
              steerCalled.resolve();
              if (completeBeforeThrow) {
                await completeTurn(registry, "codex", threadId, activeTurnId);
              }
              throw spec.errorFactory();
            });
          } else {
            registry = createDesktopBackendRegistry({
              codexClient: new MockBackendClient({
                initializeResult: { methods: ["thread/resume", "turn/start", "turn/steer"] },
                threads: [],
              }),
              overlayStore: createOverlayStoreMock(),
              threadTitleGenerationService: null,
            });
            registries.push(registry);
            const internals = registry as unknown as {
              claudeBackend: {
                steerTurn: (...args: unknown[]) => Promise<unknown>;
                startTurn: (params: { input: Array<{ type: string; text?: string }> }) => Promise<{
                  backend: "claude";
                  threadId: string;
                  turnId: string;
                }>;
              };
            };
            vi.spyOn(registry, "listBackends").mockResolvedValue({
              fetchedAt: Date.now(),
              backends: [{
                kind: "claude",
                label: "Claude",
                available: true,
                capabilities: {
                  listThreads: true,
                  readThread: true,
                  startThread: true,
                  startTurn: true,
                  interruptTurn: true,
                  steerTurn: true,
                  forkThread: true,
                  archiveThread: true,
                  startReview: false,
                  compactThread: true,
                },
              }],
            } as unknown as Awaited<ReturnType<DesktopBackendRegistry["listBackends"]>>);
            vi.spyOn(internals.claudeBackend, "startTurn").mockImplementation(async (params) => {
              const text = params.input
                .flatMap((item) => item.type === "text" && item.text ? [item.text] : [])
                .join("\n");
              startedFollowUps.push(text);
              return { backend: "claude", threadId, turnId: "turn-followup" };
            });
            vi.spyOn(internals.claudeBackend, "steerTurn").mockImplementationOnce(async () => {
              steerCalled.resolve();
              if (completeBeforeThrow) {
                await completeTurn(registry, "claude", threadId, activeTurnId);
              }
              throw spec.errorFactory();
            });
            await registry.publishLocalEvent({
              backend: "claude",
              notification: {
                method: "turn/started",
                params: { threadId, turnId: activeTurnId, turn: { id: activeTurnId } },
              },
            });
          }

          const heldEvents: unknown[] = [];
          registry.onEvent((event) => {
            if (event.notification.method === "thread/turnQueue/updated") {
              const params = event.notification.params;
              if (
                params.status === "blocked"
                || params.status === "held"
                || params.manualReleaseRequired
              ) {
                heldEvents.push(params);
              }
            }
          });

          const submitted = await registry.submitTurnIfIdle({
            backend: spec.backend,
            threadId,
            input: [{ type: "text", text: "PwrAgent resumed this thread because its prerequisites were met." }],
            origin: "automation",
            joinRunningTurn: true,
            messageOrigin: { kind: "pwragent", dependencyId: `dep-${spec.label}` },
          });
          expect(submitted.status).toBe("queued");

          await steerCalled.promise;
          if (!completeBeforeThrow) {
            // Give the steer catch block a chance to settle before turn/completed arrives,
            // matching the real ACP notification queue where finishTrackedTurn runs before
            // turn/completed reaches BackendRegistry.
            await new Promise((resolve) => setTimeout(resolve, 10));
            expect(heldEvents).toEqual([]);
            await completeTurn(registry, spec.backend, threadId, activeTurnId);
          }

          await waitForCondition(() => startedFollowUps.length === 1);
          expect(startedFollowUps[0]).toContain("prerequisites were met");
          expect(heldEvents).toEqual([]);
          await registry.close();
          registries.pop();
        },
      ),
      { numRuns: 26 },
    );
  });

  it("does not steer a continueAfter wakeup into an active Antigravity /compact turn and starts it once /compact completes", async () => {
    const sessions = [sessionFixture(ANTIGRAVITY, { availableCommands: COMPACT_COMMANDS })];
    const startedPrompts: string[] = [];
    const steeredPrompts: string[] = [];
    const fixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      installedAgent: steerableAcpAgent(ANTIGRAVITY),
      sessionId: SESSION_ID,
      sessions,
      supportsTurnSteering: true,
      startPrompt: vi.fn((params: { prompt: string; turnId?: string }) => {
        startedPrompts.push(params.prompt);
        return { sessionId: SESSION_ID, turnId: params.turnId ?? `turn-${startedPrompts.length}` };
      }),
      steerSession: vi.fn(async (params: { text: string }) => {
        steeredPrompts.push(params.text);
        return { delivery: "currentTurn" as const };
      }),
    });
    const { registry } = fixture;
    registries.push(registry);

    const first = await registry.startTurn({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "Build Wave 4" }],
    });

    // Simulate ThreadAutoCompactionMonitor tracking an in-flight steered `/compact`.
    let autoCompactionPhase: "steering" | "compacting" | "verifying" = "steering";
    registry.setThreadAutoCompactionReader((backend, threadId) => (
      backend === ANTIGRAVITY && threadId === SESSION_ID
        ? {
            threadId,
            phase: autoCompactionPhase,
            ...(autoCompactionPhase !== "verifying" ? { turnId: first.turnId } : {}),
            via: "steer",
          }
        : undefined
    ));

    const submitted = await registry.submitTurnIfIdle({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "PwrAgent resumed this thread because its prerequisites were met (all of 1)." }],
      origin: "automation",
      joinRunningTurn: true,
      messageOrigin: { kind: "pwragent", dependencyId: "dep-wave-4c" },
    });
    expect(submitted.status).toBe("queued");

    // Let any queued drain timers run while `/compact` is still active.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(steeredPrompts).toEqual([]);
    expect(startedPrompts).toEqual(["Build Wave 4"]);

    // Transition to compacting phase on the same active turn — still must not steer.
    autoCompactionPhase = "compacting";
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(steeredPrompts).toEqual([]);

    // Now `/compact` finishes and the turn completes.
    autoCompactionPhase = "verifying";
    await completeTurn(registry, ANTIGRAVITY, SESSION_ID, first.turnId);

    await waitForCondition(() => startedPrompts.length === 2);
    expect(startedPrompts[1]).toContain("prerequisites were met");
    expect(steeredPrompts).toEqual([]);
  });

  it("refuses non-compact steering into an active Antigravity /compact turn and enforces expectedTurnId on AcpAgentClient", async () => {
    const prompt1 = createDeferred<{ stopReason: string }>();
    const compactPrompt = createDeferred<{ stopReason: string }>();
    let promptCalls = 0;
    const transport = new FakeAcpAgentTransport({
      initialize: { protocolVersion: 1, agentCapabilities: { loadSession: true } },
    });
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/prompt") {
        promptCalls += 1;
        if (promptCalls === 1) return await prompt1.promise;
        if (promptCalls === 2) return await compactPrompt.promise;
        return { stopReason: "end_turn" };
      }
      return await baseRequest(method, params, timeoutMs);
    };
    const session = sessionFixture(ANTIGRAVITY, {
      agentSessionId: "proto-session-1",
      availableCommands: COMPACT_COMMANDS,
    });
    const store = createAcpSessionStoreMock([session]);
    const client = new AcpAgentClient({
      backendId: ANTIGRAVITY,
      transport,
      store,
      supportsTurnSteering: true,
    });
    clients.push(client);
    await client.initialize();

    await client.startPrompt({
      sessionId: SESSION_ID,
      prompt: "Initial task",
      turnId: "turn-1",
    });
    await waitForCondition(() => promptCalls === 1);
    expect(client.isSessionCompacting(SESSION_ID)).toBe(false);

    // Mismatched expectedTurnId must be rejected instead of steering the wrong turn.
    await expect(client.steerSession({
      sessionId: SESSION_ID,
      expectedTurnId: "stale-turn-0",
      text: "Stale steer",
      content: [{ type: "text", text: "Stale steer" }],
      interjectionId: "steer-stale",
    })).rejects.toThrow("expected active turn id `stale-turn-0` but found `turn-1`");

    // Start a steered `/compact` handoff.
    const compactSteer = client.steerSession({
      sessionId: SESSION_ID,
      expectedTurnId: "turn-1",
      text: "/compact",
      content: [{ type: "text", text: "/compact" }],
      interjectionId: "steer-compact",
    });
    await waitForCondition(() => promptCalls === 2);
    expect(client.isSessionCompacting(SESSION_ID)).toBe(true);

    // Detach the initial prompt and confirm `/compact` took ownership via a live update.
    prompt1.resolve({ stopReason: "end_turn" });
    await new Promise((resolve) => setImmediate(resolve));
    transport.emitSessionUpdate("proto-session-1", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Compacting..." },
    });
    await compactSteer;
    expect(client.isSessionCompacting(SESSION_ID)).toBe(true);

    // A non-compact steer must NOT detach `/compact` or overwrite `isCompactCommand`.
    await expect(client.steerSession({
      sessionId: SESSION_ID,
      expectedTurnId: "turn-1",
      text: "Follow up while compacting",
      content: [{ type: "text", text: "Follow up while compacting" }],
      interjectionId: "steer-followup",
    })).rejects.toThrow("The Antigravity turn is compacting and cannot accept steering");
    expect(promptCalls).toBe(2);
    expect(client.isSessionCompacting(SESSION_ID)).toBe(true);

    compactPrompt.resolve({ stopReason: "end_turn" });
    await waitForCondition(() => store.getSession(ANTIGRAVITY, SESSION_ID)?.status === "idle");
    expect(client.isSessionCompacting(SESSION_ID)).toBe(false);
  });

  it("classifies Antigravity turn-finished steer errors as no_active_turn in controlActiveTurn", async () => {
    const sessions = [sessionFixture(ANTIGRAVITY, { status: "active" })];
    const fixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      installedAgent: steerableAcpAgent(ANTIGRAVITY),
      sessionId: SESSION_ID,
      sessions,
      supportsTurnSteering: true,
      startPrompt: vi.fn((params: { turnId?: string }) => {
        sessions[0]!.status = "active";
        return { sessionId: SESSION_ID, turnId: params.turnId ?? "turn-1" };
      }),
      steerSession: vi.fn(async () => {
        throw new Error("The Antigravity turn finished before steering was accepted");
      }),
    });
    const { registry } = fixture;
    registries.push(registry);

    const started = await registry.startTurn({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "Work" }],
    });

    const result = await registry.controlActiveTurn({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      operation: "steer",
      requestId: "ctrl-steer-1",
      expectedTurnId: started.turnId,
      input: [{ type: "text", text: "Nudge" }],
    });
    expect(result).toMatchObject({
      ok: false,
      error: { code: "no_active_turn" },
    });
  });

  it("does not classify genuine steering failures as retryable and keeps non-compacting follow-up turns steerable", async () => {
    for (const message of [
      "ACP client disposed before steering was accepted",
      "Thread workspace is unavailable: /missing",
      "backend disconnected",
      "Thread is locked",
      "Installed Antigravity CLI does not support turn steering over ACP",
      "Grok did not queue the interjection",
    ]) {
      expect(isRetryableQueuedSteerError(new Error(message)), message).toBe(false);
    }

    const sessions = [sessionFixture(ANTIGRAVITY, { availableCommands: COMPACT_COMMANDS })];
    const steeredPrompts: string[] = [];
    const fixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      installedAgent: steerableAcpAgent(ANTIGRAVITY),
      sessionId: SESSION_ID,
      sessions,
      supportsTurnSteering: true,
      startPrompt: vi.fn((params: { turnId?: string }) => {
        sessions[0]!.status = "active";
        return { sessionId: SESSION_ID, turnId: params.turnId ?? "turn-after-compact" };
      }),
      steerSession: vi.fn(async (params: { text: string }) => {
        steeredPrompts.push(params.text);
        return { delivery: "currentTurn" as const };
      }),
    });
    const { registry } = fixture;
    registries.push(registry);

    // During a settle window after `/compact` ended, `turnId` is omitted from
    // the auto-compaction status; a newer turn must still accept steering.
    registry.setThreadAutoCompactionReader((backend, threadId) => (
      backend === ANTIGRAVITY && threadId === SESSION_ID
        ? { threadId, phase: "compacting", via: "start" }
        : undefined
    ));

    await registry.startTurn({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "New normal turn" }],
    });
    expect(registry.isActiveTurnCompacting({ backend: ANTIGRAVITY, threadId: SESSION_ID })).toBe(false);

    await registry.submitTurnIfIdle({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "Steer into normal turn" }],
      origin: "automation",
      joinRunningTurn: true,
      messageOrigin: { kind: "pwragent", dependencyId: "dep-normal" },
    });
    await waitForCondition(() => steeredPrompts.length === 1);
    expect(steeredPrompts).toEqual(["Steer into normal turn"]);
  });
});
