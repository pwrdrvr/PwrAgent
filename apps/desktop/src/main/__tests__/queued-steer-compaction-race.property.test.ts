import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import type { ThreadTurnQueue } from "@pwragent/owner-core/thread-turn-queue";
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
import { isClaudeCompactTurnInput } from "../claude/claude-backend";
import {
  createAcpSessionStoreMock,
  createDeferred,
  createKimiAgentRecord,
  createKimiAcpRegistry,
  createOverlayStoreMock,
  discoverCodexBackendForTest,
  flushAsync,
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

function registryTurnQueue(registry: DesktopBackendRegistry): ThreadTurnQueue {
  return (registry as unknown as { threadTurnQueue: ThreadTurnQueue }).threadTurnQueue;
}

type ClaudeBackendStub = {
  steerTurn: (...args: unknown[]) => Promise<unknown>;
  startTurn: (params: {
    threadId: string;
    input: Array<{ type: string; text?: string }>;
    isCompactCommand?: boolean;
  }) => Promise<{
    backend: "claude";
    threadId: string;
    turnId: string;
  }>;
  supportsCompactCommand: (threadId: string) => Promise<boolean>;
  hasActiveOperation: (threadId: string) => boolean;
  isSessionCompacting?: (threadId: string) => boolean;
};

function stubClaudeRegistry(): {
  registry: DesktopBackendRegistry;
  claudeBackend: ClaudeBackendStub;
} {
  const registry = createDesktopBackendRegistry({
    codexClient: new MockBackendClient({
      initializeResult: { methods: ["thread/resume", "turn/start", "turn/steer", "thread/compact/start"] },
      threads: [],
    }),
    overlayStore: createOverlayStoreMock(),
    threadTitleGenerationService: null,
  });
  registries.push(registry);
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
  const { claudeBackend } = registry as unknown as { claudeBackend: ClaudeBackendStub };
  return { registry, claudeBackend };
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

const STEER_RACE_MATRIX = STEER_RACE_SPECS.flatMap((spec) => [
  { ...spec, completeBeforeThrow: true, timing: "completed-before-throw" },
  { ...spec, completeBeforeThrow: false, timing: "completed-after-throw" },
]);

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

async function drainQueueTicks(): Promise<void> {
  for (let index = 0; index < 4; index += 1) {
    await flushAsync();
  }
}

describe("queued-steer and compaction dispatch races", () => {
  it("classifies Claude /compact prompts and retryable steer errors consistently over arbitrary text", () => {
    const spacesArb = fc.string({ unit: fc.constantFrom(" ", "\t", "\n"), maxLength: 3 });
    const compactVerbArb = fc.constantFrom("/compact", "/COMPACT", "/Compact");
    const trailingArgsArb = fc.string({ maxLength: 24 }).filter((text) => !/^\S/.test(text));
    fc.assert(
      fc.property(spacesArb, compactVerbArb, trailingArgsArb, spacesArb, (lead, verb, args, tail) => {
        expect(isClaudeCompactTurnInput([{ type: "text", text: `${lead}${verb}${args}${tail}` }])).toBe(true);
      }),
    );

    const nonCompactWordArb = fc.string({ minLength: 1, maxLength: 24 })
      .filter((text) => !/^\s*\/compact(?:\s|$)/i.test(text));
    fc.assert(
      fc.property(nonCompactWordArb, (text) => {
        expect(isClaudeCompactTurnInput([{ type: "text", text }])).toBe(false);
      }),
    );

    const nonRaceTokenArb = fc.constantFrom(
      "ACP client disposed before steering was accepted",
      "Thread workspace is unavailable",
      "backend disconnected",
      "Thread is locked",
      "Installed Antigravity CLI does not support turn steering over ACP",
      "Grok did not queue the interjection",
      "JSON-RPC timeout",
    );
    const suffixArb = fc.string({ unit: fc.constantFrom("a", "b", "0", " ", ":", "/"), maxLength: 16 });
    fc.assert(
      fc.property(nonRaceTokenArb, suffixArb, (base, suffix) => {
        expect(isRetryableQueuedSteerError(new Error(`${base} ${suffix}`))).toBe(false);
      }),
    );
  });

  it.each(STEER_RACE_MATRIX)(
    "never enters Held state on $label ($timing)",
    async (spec) => {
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
            if (spec.completeBeforeThrow) {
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
          if (spec.completeBeforeThrow) {
            await completeTurn(registry, "codex", threadId, activeTurnId);
          }
          throw spec.errorFactory();
        });
      } else {
        const stub = stubClaudeRegistry();
        registry = stub.registry;
        vi.spyOn(stub.claudeBackend, "startTurn").mockImplementation(async (params) => {
          const text = params.input
            .flatMap((item) => item.type === "text" && item.text ? [item.text] : [])
            .join("\n");
          startedFollowUps.push(text);
          return { backend: "claude", threadId, turnId: "turn-followup" };
        });
        vi.spyOn(stub.claudeBackend, "steerTurn").mockImplementationOnce(async () => {
          steerCalled.resolve();
          if (spec.completeBeforeThrow) {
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
      if (!spec.completeBeforeThrow) {
        const queue = registryTurnQueue(registry);
        await waitForCondition(() => !queue.hasDispatchInFlight({ backend: spec.backend, threadId }));
        const waiting = queue.getQueuedEntries({ backend: spec.backend, threadId });
        expect(waiting).toHaveLength(1);
        expect(waiting[0]?.manualReleaseRequired).not.toBe(true);
        expect(heldEvents).toEqual([]);
        await completeTurn(registry, spec.backend, threadId, activeTurnId);
      }

      await waitForCondition(() => startedFollowUps.length === 1);
      expect(startedFollowUps[0]).toContain("prerequisites were met");
      expect(heldEvents).toEqual([]);
    },
  );

  it("forwards expectedTurnId from DesktopBackendRegistry.steerTurn to AcpAgentClient for Antigravity", async () => {
    const sessions = [sessionFixture(ANTIGRAVITY, { status: "active" })];
    const receivedSteers: Array<{ expectedTurnId?: string; text: string }> = [];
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
      steerSession: vi.fn(async (params: { expectedTurnId?: string; text: string }) => {
        receivedSteers.push({ expectedTurnId: params.expectedTurnId, text: params.text });
        return { delivery: "currentTurn" as const };
      }),
    });
    const { registry } = fixture;
    registries.push(registry);

    const started = await registry.startTurn({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "Work" }],
    });

    const response = await registry.steerTurn({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      expectedTurnId: started.turnId,
      requestId: "steer-expected-turn-id",
      input: [{ type: "text", text: "Course correct" }],
    });
    expect(response).toMatchObject({ disposition: "steered", turnId: started.turnId });
    expect(receivedSteers).toEqual([{ expectedTurnId: started.turnId, text: "Course correct" }]);
  });

  it("does not steer a continueAfter wakeup into an active Antigravity /compact turn tracked by the monitor", async () => {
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
        sessions[0]!.status = "active";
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

    await drainQueueTicks();
    expect(steeredPrompts).toEqual([]);
    expect(startedPrompts).toEqual(["Build Wave 4"]);

    autoCompactionPhase = "compacting";
    await drainQueueTicks();
    expect(steeredPrompts).toEqual([]);

    autoCompactionPhase = "verifying";
    await completeTurn(registry, ANTIGRAVITY, SESSION_ID, first.turnId);

    await waitForCondition(() => startedPrompts.length === 2);
    expect(startedPrompts[1]).toContain("prerequisites were met");
    expect(steeredPrompts).toEqual([]);
  });

  it("detects active ACP compaction through AcpBackendAdapter.isActiveTurnCompacting without an auto-compaction reader", async () => {
    const sessions = [sessionFixture(ANTIGRAVITY, { availableCommands: COMPACT_COMMANDS })];
    const startedPrompts: string[] = [];
    const steeredPrompts: string[] = [];
    let compacting = true;
    const fixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      installedAgent: steerableAcpAgent(ANTIGRAVITY),
      sessionId: SESSION_ID,
      sessions,
      supportsTurnSteering: true,
      startPrompt: vi.fn((params: { prompt: string; turnId?: string }) => {
        sessions[0]!.status = "active";
        startedPrompts.push(params.prompt);
        return { sessionId: SESSION_ID, turnId: params.turnId ?? `turn-${startedPrompts.length}` };
      }),
      steerSession: vi.fn(async (params: { text: string }) => {
        steeredPrompts.push(params.text);
        return { delivery: "currentTurn" as const };
      }),
    });
    (fixture.acpClient as { isSessionCompacting?: (sessionId: string) => boolean }).isSessionCompacting =
      (sessionId) => sessionId === SESSION_ID && compacting;
    const { registry } = fixture;
    registries.push(registry);

    const first = await registry.startTurn({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "/compact" }],
    });
    expect(registry.isActiveTurnCompacting({ backend: ANTIGRAVITY, threadId: SESSION_ID })).toBe(true);

    const submitted = await registry.submitTurnIfIdle({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "Wait for manual ACP /compact" }],
      origin: "automation",
      joinRunningTurn: true,
      messageOrigin: { kind: "pwragent", dependencyId: "dep-acp-manual" },
    });
    expect(submitted.status).toBe("queued");

    await drainQueueTicks();
    expect(steeredPrompts).toEqual([]);

    compacting = false;
    await completeTurn(registry, ANTIGRAVITY, SESSION_ID, first.turnId);
    await waitForCondition(() => startedPrompts.length === 2);
    expect(startedPrompts[1]).toBe("Wait for manual ACP /compact");
    expect(steeredPrompts).toEqual([]);
  });

  it("detects both manual Claude /compact after startDirectTurn resolves and Claude auto-compaction via ThreadTurnQueue", async () => {
    const { registry, claudeBackend } = stubClaudeRegistry();
    const startedInputs: Array<{ text: string; isCompactCommand?: boolean }> = [];
    const steeredPrompts: string[] = [];
    let turnCounter = 0;

    vi.spyOn(claudeBackend, "supportsCompactCommand").mockResolvedValue(true);
    vi.spyOn(claudeBackend, "hasActiveOperation").mockReturnValue(false);
    vi.spyOn(claudeBackend, "startTurn").mockImplementation(async (params) => {
      const turnId = `claude-turn-${++turnCounter}`;
      const text = params.input
        .flatMap((item) => item.type === "text" && item.text ? [item.text] : [])
        .join("\n");
      startedInputs.push({ text, isCompactCommand: params.isCompactCommand });
      await registry.publishLocalEvent({
        backend: "claude",
        notification: {
          method: "turn/started",
          params: { threadId: params.threadId, turnId, turn: { id: turnId } },
        },
      });
      return { backend: "claude", threadId: params.threadId, turnId };
    });
    vi.spyOn(claudeBackend, "steerTurn").mockImplementation(async () => {
      steeredPrompts.push("steered");
      return { threadId: SESSION_ID, turnId: "unexpected", messageId: "m-1" };
    });

    // 1. Manual Claude `/compact` starts through `startDirectTurn`, so
    // `pendingClaudeCompactions` is cleared as soon as `compactThread` resolves
    // and `ThreadTurnQueue.runningEntries` is empty while the turn runs.
    const manualCompact = await registry.compactThread({ backend: "claude", threadId: SESSION_ID });
    expect(startedInputs[0]).toEqual({ text: "/compact", isCompactCommand: true });
    expect(registryTurnQueue(registry).isRunningCompaction({ backend: "claude", threadId: SESSION_ID })).toBe(false);
    expect(registry.isActiveTurnCompacting({ backend: "claude", threadId: SESSION_ID })).toBe(true);

    const queuedDuringManual = await registry.submitTurnIfIdle({
      backend: "claude",
      threadId: SESSION_ID,
      input: [{ type: "text", text: "After manual Claude compact" }],
      origin: "automation",
      joinRunningTurn: true,
      messageOrigin: { kind: "pwragent", dependencyId: "dep-claude-manual" },
    });
    expect(queuedDuringManual.status).toBe("queued");

    await drainQueueTicks();
    expect(steeredPrompts).toEqual([]);
    expect(startedInputs).toHaveLength(1);

    await completeTurn(registry, "claude", SESSION_ID, manualCompact.turnId);
    await waitForCondition(() => startedInputs.length === 2);
    expect(startedInputs[1]?.text).toBe("After manual Claude compact");
    expect(registry.isActiveTurnCompacting({ backend: "claude", threadId: SESSION_ID })).toBe(false);
    await completeTurn(registry, "claude", SESSION_ID, `claude-turn-${turnCounter}`);

    // 2. Claude `startAutoCompaction` submits through `ThreadTurnQueue` with
    // `isCompactCommand: true`, exercising `ThreadTurnQueue.isRunningCompaction`.
    const autoCompact = await registry.startAutoCompaction({
      backend: "claude",
      threadId: SESSION_ID,
      messageOrigin: { kind: "pwragent", systemReason: "auto-compaction" },
    });
    expect(autoCompact.status).toBe("started");
    expect(registryTurnQueue(registry).isRunningCompaction({ backend: "claude", threadId: SESSION_ID })).toBe(true);
    expect(registry.isActiveTurnCompacting({ backend: "claude", threadId: SESSION_ID })).toBe(true);

    const queuedDuringAuto = await registry.submitTurnIfIdle({
      backend: "claude",
      threadId: SESSION_ID,
      input: [{ type: "text", text: "After auto Claude compact" }],
      origin: "automation",
      joinRunningTurn: true,
      messageOrigin: { kind: "pwragent", dependencyId: "dep-claude-auto" },
    });
    expect(queuedDuringAuto.status).toBe("queued");

    await drainQueueTicks();
    expect(steeredPrompts).toEqual([]);
    expect(startedInputs).toHaveLength(3);

    await completeTurn(registry, "claude", SESSION_ID, `claude-turn-${turnCounter}`);
    await waitForCondition(() => startedInputs.length === 4);
    expect(startedInputs[3]?.text).toBe("After auto Claude compact");
    expect(steeredPrompts).toEqual([]);
  });

  it("detects active Codex compaction through DesktopBackendRegistry.isActiveTurnCompacting without an auto-compaction reader", async () => {
    const codexClient = new MockBackendClient({
      initializeResult: { methods: ["thread/resume", "turn/start", "turn/steer", "thread/compact/start"] },
      threads: [{
        id: SESSION_ID,
        title: "Codex thread",
        titleSource: "fallback",
        source: "codex",
        linkedDirectories: [],
      }],
    });
    const registry = createDesktopBackendRegistry({
      codexClient,
      overlayStore: createOverlayStoreMock(),
      threadTitleGenerationService: null,
    });
    registries.push(registry);
    await discoverCodexBackendForTest(registry);

    const startedFollowUps: string[] = [];
    vi.spyOn(codexClient, "startTurn").mockImplementation(async (params) => {
      startedFollowUps.push(
        params.input.flatMap((item) => item.type === "text" ? [item.text] : []).join("\n"),
      );
      return { threadId: SESSION_ID, turnId: "codex-followup" };
    });
    const steerSpy = vi.spyOn(codexClient, "steerTurn");
    vi.spyOn(codexClient, "compactThread").mockImplementation(async ({ threadId }) => {
      const turnId = "codex-compact-turn-1";
      await codexClient.emit({
        method: "turn/started",
        params: { threadId, turn: { id: turnId, status: "inProgress", output: [] } },
      });
      return { threadId, turnId: `compact:${threadId}`, itemId: "compact-item-1" };
    });

    const compacted = await registry.compactThread({ backend: "codex", threadId: SESSION_ID });
    expect(compacted.turnId).toBe("codex-compact-turn-1");
    expect(registry.isActiveTurnCompacting({ backend: "codex", threadId: SESSION_ID })).toBe(true);

    const submitted = await registry.submitTurnIfIdle({
      backend: "codex",
      threadId: SESSION_ID,
      input: [{ type: "text", text: "After Codex compact" }],
      origin: "automation",
      joinRunningTurn: true,
      messageOrigin: { kind: "pwragent", dependencyId: "dep-codex-compact" },
    });
    expect(submitted.status).toBe("queued");

    await drainQueueTicks();
    expect(steerSpy).not.toHaveBeenCalled();

    await codexClient.emit({
      method: "turn/completed",
      params: {
        threadId: SESSION_ID,
        turnId: compacted.turnId,
        turn: { id: compacted.turnId, status: "completed", output: [] },
      },
    });
    await waitForCondition(() => startedFollowUps.length === 1);
    expect(startedFollowUps).toEqual(["After Codex compact"]);
    expect(steerSpy).not.toHaveBeenCalled();
    expect(registry.isActiveTurnCompacting({ backend: "codex", threadId: SESSION_ID })).toBe(false);
  });

  it("refuses manual retry of a held queued-steer via releaseQueuedTurnWithDisposition while the active turn is compacting", async () => {
    const sessions = [sessionFixture(ANTIGRAVITY, { availableCommands: COMPACT_COMMANDS })];
    let compacting = false;
    const steerSpy = vi.fn(async () => {
      throw new Error("backend disconnected");
    });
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
      steerSession: steerSpy,
    });
    (fixture.acpClient as { isSessionCompacting?: (sessionId: string) => boolean }).isSessionCompacting =
      (sessionId) => sessionId === SESSION_ID && compacting;
    const { registry } = fixture;
    registries.push(registry);

    await registry.startTurn({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "Work" }],
    });

    const submitted = await registry.submitTurnIfIdle({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "Retryable once idle" }],
      origin: "automation",
      joinRunningTurn: true,
      messageOrigin: { kind: "pwragent", dependencyId: "dep-held-retry" },
    });
    expect(submitted.status).toBe("queued");

    const queue = registryTurnQueue(registry);
    await waitForCondition(() => queue.getQueuedEntries({ backend: ANTIGRAVITY, threadId: SESSION_ID })[0]?.manualReleaseRequired === true);
    const heldEntry = queue.getQueuedEntries({ backend: ANTIGRAVITY, threadId: SESSION_ID })[0]!;
    expect(steerSpy).toHaveBeenCalledTimes(1);

    // Once `/compact` is active on the running turn, Retry must answer `busy`
    // without clearing the hold or attempting to steer into `/compact`.
    compacting = true;
    const release = await registry.releaseQueuedTurnWithDisposition(heldEntry.id);
    expect(release).toEqual({
      queueEntryId: heldEntry.id,
      disposition: "busy",
    });
    expect(steerSpy).toHaveBeenCalledTimes(1);
    expect(queue.getQueuedEntries({ backend: ANTIGRAVITY, threadId: SESSION_ID })[0]?.manualReleaseRequired).toBe(true);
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

    await expect(client.steerSession({
      sessionId: SESSION_ID,
      expectedTurnId: "stale-turn-0",
      text: "Stale steer",
      content: [{ type: "text", text: "Stale steer" }],
      interjectionId: "steer-stale",
    })).rejects.toThrow("expected active turn id `stale-turn-0` but found `turn-1`");

    const compactSteer = client.steerSession({
      sessionId: SESSION_ID,
      expectedTurnId: "turn-1",
      text: "/compact",
      content: [{ type: "text", text: "/compact" }],
      interjectionId: "steer-compact",
    });
    await waitForCondition(() => promptCalls === 2);
    expect(client.isSessionCompacting(SESSION_ID)).toBe(true);

    prompt1.resolve({ stopReason: "end_turn" });
    await flushAsync();
    transport.emitSessionUpdate("proto-session-1", {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Compacting..." },
    });
    await compactSteer;
    expect(client.isSessionCompacting(SESSION_ID)).toBe(true);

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

  it("classifies Antigravity turn-finished and turn-cancelled steer errors as no_active_turn in controlActiveTurn", async () => {
    for (const message of [
      "The Antigravity turn finished before steering was accepted",
      "The active Antigravity turn was cancelled before steering was accepted",
    ]) {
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
          throw new Error(message);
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
        requestId: `ctrl-steer-${message.length}`,
        expectedTurnId: started.turnId,
        input: [{ type: "text", text: "Nudge" }],
      });
      expect(result).toMatchObject({
        ok: false,
        error: { code: "no_active_turn" },
      });
    }
  });

  it("keeps non-compacting follow-up turns steerable during an auto-compaction settle window", async () => {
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
