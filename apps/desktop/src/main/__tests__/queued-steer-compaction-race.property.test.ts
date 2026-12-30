import fc from "fast-check";
import { CompactTurnSteerDeferred } from "@pwragent/owner-core/thread-steer-submission-lifecycle";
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
    runningTurnShutdownStopTimeoutMs: 5,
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
      const followUpDispatch = createDeferred<unknown>();
      registry.onEvent((event) => {
        if (event.backend === spec.backend && event.notification.method === "thread/turnQueue/updated") {
          const params = event.notification.params;
          if (params.threadId !== threadId) return;
          if (
            params.status === "blocked"
            || params.status === "held"
            || params.manualReleaseRequired
          ) {
            heldEvents.push(params);
          }
          if (params.status !== "queued" || params.manualReleaseRequired) {
            followUpDispatch.resolve(params);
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

      // Terminal delivery and the replacement turn can yield to host I/O.
      // The queue event confirms the replacement was accepted.
      expect(await followUpDispatch.promise).toMatchObject({ status: "started" });
      expect(startedFollowUps).toEqual([expect.stringContaining("prerequisites were met")]);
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

  it("drains a deferred Antigravity steer into the still-running turn as soon as mid-turn compaction clears on contextWindow update", async () => {
    const sessions = [sessionFixture(ANTIGRAVITY, { availableCommands: COMPACT_COMMANDS })];
    const steeredPrompts: string[] = [];
    let compacting = true;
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
      input: [{ type: "text", text: "Long benchmark" }],
    });
    await expectDeferredComposerSteer(registry, ANTIGRAVITY, first.turnId);
    expect(steeredPrompts).toEqual([]);

    // Compaction clears mid-turn as the provider reports its post-compaction fill;
    // the deferred user steer must drain into the still-running turn without waiting for turn end.
    compacting = false;
    await registry.publishLocalEvent({
      backend: ANTIGRAVITY,
      notification: {
        method: "thread/contextWindow/updated",
        params: {
          threadId: SESSION_ID,
          turnId: first.turnId,
          usedTokens: 104_858,
          modelContextWindow: 1_048_576,
        },
      },
    });
    await waitForCondition(() => steeredPrompts.length === 1);
    expect(steeredPrompts).toEqual(["Composer follow-up"]);
  });

  it("clears ThreadTurnQueue running compaction and drains deferred steers when an auto-started Antigravity /compact continues mid-turn", async () => {
    const sessions = [sessionFixture(ANTIGRAVITY, { availableCommands: COMPACT_COMMANDS })];
    const steeredPrompts: string[] = [];
    let compacting = true;
    const fixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      installedAgent: steerableAcpAgent(ANTIGRAVITY),
      sessionId: SESSION_ID,
      sessions,
      supportsTurnSteering: true,
      startPrompt: vi.fn((params: { turnId?: string }) => {
        sessions[0]!.status = "active";
        return { sessionId: SESSION_ID, turnId: params.turnId ?? "compact-turn-1" };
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

    const started = await registry.startAutoCompaction({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      messageOrigin: { kind: "pwragent", systemReason: "auto-compaction" },
    });
    expect(started.status).toBe("started");
    const compactTurnId = started.status === "started" ? started.turnId! : "compact-turn-1";
    expect(registryTurnQueue(registry).isRunningCompaction({ backend: ANTIGRAVITY, threadId: SESSION_ID })).toBe(true);

    await expectDeferredComposerSteer(registry, ANTIGRAVITY, compactTurnId);
    expect(steeredPrompts).toEqual([]);

    // Mid-turn continuation clears AcpAgentClient compacting and emits ordinary contextWindow update.
    compacting = false;
    await registry.publishLocalEvent({
      backend: ANTIGRAVITY,
      notification: {
        method: "thread/contextWindow/updated",
        params: {
          threadId: SESSION_ID,
          turnId: compactTurnId,
          usedTokens: 104_858,
          modelContextWindow: 1_048_576,
        },
      },
    });
    await waitForCondition(() => steeredPrompts.length === 1);
    expect(registryTurnQueue(registry).isRunningCompaction({ backend: ANTIGRAVITY, threadId: SESSION_ID })).toBe(false);
    expect(steeredPrompts).toEqual(["Composer follow-up"]);
  });

  async function expectDeferredComposerSteer(registry: DesktopBackendRegistry, backend: AppServerBackendKind, turnId: string) {
    const target = { backend, threadId: SESSION_ID };
    const input = [{ type: "text" as const, text: "Composer follow-up" }];
    const settings = { executionMode: "default" as const, model: "chosen", reasoningEffort: "high" };
    const request = {
      ...target, input, expectedTurnId: turnId, requestId: "composer",
      fallback: { displayText: "Composer follow-up", turn: { ...settings, input } },
    };
    await expect(registry.steerTurn({ ...request, expectedTurnId: "stale" })).rejects.toThrow(/expected active turn id/);
    const receipt = await registry.steerTurn(request);
    expect(receipt).toMatchObject({ disposition: "queued", queueEntryId: expect.any(String) });
    expect(await registry.steerTurn(request)).toEqual(receipt);
    await drainQueueTicks();
    expect(registryTurnQueue(registry).getQueuedEntries(target)).toMatchObject([
      { ...settings, input, delivery: "queued-steer", id: receipt.queueEntryId },
    ]);
  }

  it.each(["queued", "composer", "steered compact", "refused compact", "manual rejection", "late monitor"] as const)("waits for Antigravity compaction (%s)", async (source) => {
    const sessions = [sessionFixture(ANTIGRAVITY, { availableCommands: COMPACT_COMMANDS })];
    const startedPrompts: string[] = [];
    const steeredPrompts: string[] = [];
    const handoff = Promise.withResolvers<void>();
    let compacting = source === "queued" || source === "composer";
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
        if (source === "manual rejection" && params.text === "/compact") {
          compacting = true;
          try {
            await handoff.promise;
            throw new Error("Replacement refused");
          } finally {
            compacting = false;
          }
        }
        steeredPrompts.push(params.text);
        return { delivery: "currentTurn" as const };
      }),
    });
    (fixture.acpClient as { isSessionCompacting?: (sessionId: string) => boolean }).isSessionCompacting =
      (sessionId) => sessionId === SESSION_ID && compacting;
    const { registry } = fixture;
    registries.push(registry);

    const target = { backend: ANTIGRAVITY, threadId: SESSION_ID };
    const first = await registry.startTurn({
      ...target, input: [{ type: "text", text: compacting ? "/compact" : "Work" }],
    });
    if (source === "manual rejection") {
      const manual = registry.steerTurn({
        ...target, expectedTurnId: first.turnId, requestId: "manual-compact",
        input: [{ type: "text", text: "/compact" }],
      });
      await waitForCondition(() => compacting);
      try {
        await expectDeferredComposerSteer(registry, ANTIGRAVITY, first.turnId);
        expect(steeredPrompts).toEqual([]);
      } finally {
        handoff.resolve();
        await expect(manual).rejects.toThrow("Replacement refused");
      }
      // No monitor event or turn terminal follows a manual rejection.
      await drainQueueTicks();
      expect(steeredPrompts).toEqual(["Composer follow-up"]);
      expect(startedPrompts).toEqual(["Work"]);
      return;
    }
    if (!compacting) {
      // The monitor can claim the turn while ACP input preparation yields.
      let steering = source !== "late monitor";
      registry.setThreadAutoCompactionReader(() => {
        if (!steering) {
          queueMicrotask(() => { steering = true; });
          return undefined;
        }
        return { threadId: SESSION_ID, turnId: first.turnId, phase: "steering", via: "steer" };
      });
      if (source === "late monitor") {
        const result = await registry.steerTurn({
          ...target, expectedTurnId: first.turnId, requestId: "late-monitor",
          input: [{ type: "text", text: "Composer follow-up" }],
        });
        expect(steeredPrompts).toEqual([]);
        expect(result.disposition).toBe("queued");
      } else if (source === "refused compact") {
        // The compact handoff failed. The original prompt still owns this turn.
        await expectDeferredComposerSteer(registry, ANTIGRAVITY, first.turnId);
        registry.setThreadAutoCompactionReader(undefined);
        const event = {
          backend: ANTIGRAVITY,
          notification: {
            method: "thread/autoCompaction/updated" as const,
            params: { threadId: SESSION_ID, phase: "armed" as const },
          },
        };
        await registry.publishLocalEvent(event);
        await registry.publishLocalEvent(event);
        await waitForCondition(() => steeredPrompts.length === 1);
        await drainQueueTicks();
        expect(steeredPrompts).toEqual(["Composer follow-up"]);
        expect(startedPrompts).toEqual(["Work"]);
        return;
      }
      await registry.steerAutoCompaction({
        ...target, expectedTurnId: first.turnId, requestId: "auto-compact",
        messageOrigin: { kind: "pwragent", systemReason: "auto-compaction" },
      });
      expect(steeredPrompts.splice(0)).toEqual(["/compact"]);
      compacting = true;
      registry.setThreadAutoCompactionReader(undefined);
    }
    expect(registry.isActiveTurnCompacting(target)).toBe(true);
    if (source === "composer" || source === "steered compact") {
      await expectDeferredComposerSteer(registry, ANTIGRAVITY, first.turnId);
    } else if (source === "queued") {
      const submitted = await registry.submitTurnIfIdle({
        backend: ANTIGRAVITY,
        threadId: SESSION_ID,
        input: [{ type: "text", text: "Wait for manual ACP /compact" }],
        origin: "automation",
        joinRunningTurn: true,
        messageOrigin: { kind: "pwragent", dependencyId: "dep-acp-manual" },
      });
      expect(submitted.status).toBe("queued");
    }
    await drainQueueTicks();
    expect(steeredPrompts).toEqual([]);

    compacting = false;
    await completeTurn(registry, ANTIGRAVITY, SESSION_ID, first.turnId);
    await waitForCondition(() => startedPrompts.length === 2);
    await drainQueueTicks();
    expect(startedPrompts.slice(1)).toEqual([source === "queued" ? "Wait for manual ACP /compact" : "Composer follow-up"]);
    expect(steeredPrompts).toEqual([]);
  });

  it.each(["queued", "composer"])("waits for manual and owner-started Claude compaction (%s)", async (source) => {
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

    if (source === "composer") {
      await expectDeferredComposerSteer(registry, "claude", manualCompact.turnId);
    } else {
      const queuedDuringManual = await registry.submitTurnIfIdle({
        backend: "claude",
        threadId: SESSION_ID,
        input: [{ type: "text", text: "After manual Claude compact" }],
        origin: "automation",
        joinRunningTurn: true,
        messageOrigin: { kind: "pwragent", dependencyId: "dep-claude-manual" },
      });
      expect(queuedDuringManual.status).toBe("queued");
    }
    await drainQueueTicks();
    expect(steeredPrompts).toEqual([]);
    expect(startedInputs).toHaveLength(1);

    await completeTurn(registry, "claude", SESSION_ID, manualCompact.turnId);
    await waitForCondition(() => startedInputs.length === 2);
    expect(startedInputs[1]?.text).toBe(source === "composer" ? "Composer follow-up" : "After manual Claude compact");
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

  it.each(["composer", "interrupt", "queued"])("restores one %s steer when Claude starts compacting during input preparation", async (source) => {
    const { registry, claudeBackend } = stubClaudeRegistry();
    const target = { backend: "claude" as const, threadId: SESSION_ID };
    const turnId = "running";
    const input = [{ type: "text" as const, text: "Resume after SDK compact" }];
    let compacting = false;
    claudeBackend.isSessionCompacting = () => compacting;
    vi.spyOn(claudeBackend, "hasActiveOperation").mockReturnValue(true);
    const steer = vi.spyOn(claudeBackend, "steerTurn")
      .mockImplementationOnce(async (params) => {
        expect(params).toMatchObject({ rejectIfCompacting: true });
        compacting = true;
        throw new CompactTurnSteerDeferred();
      })
      .mockResolvedValue({ threadId: SESSION_ID, turnId, messageId: "accepted" });
    await registry.publishLocalEvent({
      backend: "claude",
      notification: { method: "turn/started", params: { threadId: SESSION_ID, turnId, turn: { id: turnId } } },
    });
    if (source !== "queued") {
      const request = {
        ...target, input, expectedTurnId: turnId, requestId: "late",
        ...(source === "interrupt" ? { delivery: "now" as const } : {}),
      };
      const receipt = await registry.steerTurn(request);
      expect(receipt.disposition).toBe("queued");
      expect(await registry.steerTurn(request)).toEqual(receipt);
    } else {
      await registry.submitTurnIfIdle({
        ...target, input, origin: "automation", joinRunningTurn: true,
        messageOrigin: { kind: "pwragent", dependencyId: "during-compact" },
      });
    }
    const queue = registryTurnQueue(registry);
    await waitForCondition(() => compacting && queue.getQueuedEntries(target).length === 1);
    expect(queue.getQueuedEntries(target)[0].manualReleaseRequired).toBeFalsy();
    compacting = false;
    queue.scheduleThreadDrain(target);
    await waitForCondition(() => steer.mock.calls.length === 2 && !queue.getQueuedEntries(target).length);
    queue.scheduleThreadDrain(target);
    await drainQueueTicks();
    expect(steer).toHaveBeenCalledTimes(2);
    expect(steer.mock.calls[1][0]).toMatchObject({ input, expectedTurnId: turnId });
    if (source === "interrupt") expect(steer.mock.calls[1][0]).toHaveProperty("delivery", "now");
    else expect(steer.mock.calls[1][0]).not.toHaveProperty("delivery", "now");
  });

  async function codexSteerFixture() {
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

    return { registry, codexClient };
  }

  it.each(["accepted", "rejected"])("retains a same-turn wake until a claimed steer is %s", async outcome => {
    const { registry, codexClient } = await codexSteerFixture();
    const target = { backend: "codex" as const, threadId: SESSION_ID };
    const turnId = "persistent";
    const start = () => codexClient.emit({
      method: "turn/started", params: { threadId: SESSION_ID, turn: { id: turnId } },
    });
    const queue = registryTurnQueue(registry);
    const ack = createDeferred<void>();
    const steer = vi.spyOn(codexClient, "steerTurn").mockImplementationOnce(async () => {
      await ack.promise;
      if (outcome === "rejected") throw new Error("no active turn to steer");
      return { threadId: SESSION_ID, turnId };
    }).mockResolvedValue({ threadId: SESSION_ID, turnId });
    await start();
    await queue.submitSteer({
      ...target, origin: "manual", input: [{ type: "text", text: "report" }],
      messageOrigin: { kind: "agent", sourceThread: { backend: "codex", threadId: "child" } },
    });
    await drainQueueTicks();
    expect(queue.hasDispatchInFlight(target)).toBe(true);
    await start();
    await start();
    await drainQueueTicks();
    expect(steer).toHaveBeenCalledTimes(1);
    ack.resolve();
    await drainQueueTicks();
    expect(steer).toHaveBeenCalledTimes(outcome === "rejected" ? 2 : 1);
    expect(queue.getQueuedEntries(target)).toEqual([]);
    expect(codexClient.startTurnCalls).toEqual([]);
  });

  it("keeps matching compaction evidence during a pending turn start", async () => {
    const { registry, codexClient } = await codexSteerFixture();
    const target = { backend: "codex" as const, threadId: SESSION_ID };
    const turnId = "incoming";
    const owner = registry as unknown as { observeTurnStarted(delivery: unknown): Promise<void> };
    const observe = owner.observeTurnStarted.bind(owner);
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    vi.spyOn(owner, "observeTurnStarted").mockImplementationOnce(async delivery => {
      entered.resolve();
      await release.promise;
      await observe(delivery);
    });
    const compact = (method: "item/started" | "item/completed", id: string) => codexClient.emit({
      method, params: { threadId: SESSION_ID, turnId: id, item: { type: "contextCompaction", id: "compact" } },
    });
    const starting = codexClient.emit({
      method: "turn/started", params: { threadId: SESSION_ID, turn: { id: turnId } },
    });
    await entered.promise;
    await compact("item/started", turnId);
    await compact("item/completed", "stale");
    release.resolve();
    await starting;
    const steer = vi.spyOn(codexClient, "steerTurn").mockResolvedValue({ threadId: SESSION_ID, turnId });
    await registryTurnQueue(registry).submitSteer({
      ...target, origin: "manual", input: [{ type: "text", text: "report" }],
      messageOrigin: { kind: "agent", sourceThread: { backend: "codex", threadId: "child" } },
    });
    await drainQueueTicks();
    expect(steer).not.toHaveBeenCalled();
    await compact("item/completed", turnId);
    await drainQueueTicks();
    expect(steer).toHaveBeenCalledTimes(1);
  });

  it("retries an unsent batch on Codex re-registration but never replays an acknowledged batch into a replacement", async () => {
    const { registry, codexClient } = await codexSteerFixture();
    const target = { backend: "codex" as const, threadId: SESSION_ID };
    const start = (id: string) => codexClient.emit({
      method: "turn/started", params: { threadId: SESSION_ID, turn: { id } },
    });
    const queue = registryTurnQueue(registry);
    const ack = createDeferred<void>();
    const steer = vi.spyOn(codexClient, "steerTurn")
      .mockRejectedValueOnce(new Error("no active turn to steer"))
      .mockImplementationOnce(async () => {
        await ack.promise;
        return { threadId: SESSION_ID, turnId: "original" };
      });
    await start("original");
    await queue.submitSteer({
      ...target, origin: "manual", input: [{ type: "text", text: "only once" }],
      messageOrigin: { kind: "agent", sourceThread: { backend: "codex", threadId: "child" } },
    });
    await drainQueueTicks();
    expect(queue.getQueuedEntries(target)).toMatchObject([{ delivery: "queued-steer" }]);
    await start("original");
    await drainQueueTicks();
    expect(queue.hasDispatchInFlight(target)).toBe(true);
    await start("replacement");
    await drainQueueTicks();
    ack.resolve();
    await drainQueueTicks();
    expect(steer.mock.calls.map(([call]) => call.expectedTurnId)).toEqual(["original", "original"]);
    expect(queue.getQueuedEntries(target)).toEqual([]);
    expect(codexClient.startTurnCalls).toEqual([]);
  });

  it("rechecks a deferred FIFO on accepted operator guidance and serializes 20 + 12 + 1 across acknowledgements", async () => {
    const { registry, codexClient } = await codexSteerFixture();
    const target = { backend: "codex" as const, threadId: SESSION_ID };
    const turnId = "persistent";
    await codexClient.emit({ method: "turn/started", params: { threadId: SESSION_ID, turn: { id: turnId } } });
    const queue = registryTurnQueue(registry);
    const ack = createDeferred<void>();
    const batches: string[][] = [];
    const steer = vi.spyOn(codexClient, "steerTurn").mockRejectedValueOnce(new Error("no active turn to steer"))
      .mockImplementation(async ({ input }) => {
        const reports = input.flatMap(item => item.type === "text" && item.text.startsWith("id-") ? [item.text] : []);
        if (reports.length) {
          batches.push(reports);
          if (batches.length === 2) await ack.promise;
        }
        return { threadId: SESSION_ID, turnId };
      });
    const post = (i: number) => queue.submitSteer({
      ...target, origin: "manual", input: [{ type: "text", text: `id-${i}` }],
      messageOrigin: { kind: "agent", sourceThread: { backend: "codex", threadId: `child-${i % 2}` } },
    });
    const ids = Array.from({ length: 32 }, (_, i) => i);
    await Promise.all(ids.map(post));
    await drainQueueTicks();
    expect(steer).toHaveBeenCalledTimes(1);
    expect(queue.getQueuedEntries(target)).toHaveLength(32);
    const request = { ...target, expectedTurnId: turnId, requestId: "operator", input: [{ type: "text" as const, text: "Continue" }] };
    await registry.steerTurn(request, undefined, "desktop");
    await drainQueueTicks();
    expect(batches.map(batch => batch.length)).toEqual([20, 12]);
    expect(queue.hasDispatchInFlight(target)).toBe(true);
    await post(32);
    await registry.steerTurn(request, undefined, "desktop");
    await drainQueueTicks();
    expect(batches).toHaveLength(2);
    ack.resolve();
    await drainQueueTicks();
    expect(batches.map(batch => batch.length)).toEqual([20, 12, 1]);
    expect(batches.flat()).toEqual([...ids, 32].map(i => `id-${i}`));
    expect(steer).toHaveBeenCalledTimes(5);
    expect(queue.getQueuedEntries(target)).toEqual([]);
  });

  it.each(["live item", "owner phase", "rejection", "late rejection"] as const)(
    "drains distinct FIFO batches on same-turn Codex compact release (%s)", async (path) => {
      const { registry, codexClient } = await codexSteerFixture();
      const target = { backend: "codex" as const, threadId: SESSION_ID };
      const turnId = "persistent";
      const queue = registryTurnQueue(registry);
      const compact = (method: "item/started" | "item/completed", id = "compact") => codexClient.emit({
        method, params: { threadId: SESSION_ID, turnId, item: { type: "contextCompaction", id } },
      });
      await codexClient.emit({
        method: "turn/started", params: { threadId: SESSION_ID, turn: { id: turnId } },
      });
      const start = vi.spyOn(codexClient, "startTurn");
      const steer = vi.spyOn(codexClient, "steerTurn").mockResolvedValue({ threadId: SESSION_ID, turnId });
      const post = (i: number) => queue.submitSteer({
        ...target, origin: "manual", createdAt: 1000 + i, id: `report-${i}`,
        input: [{ type: "text", text: `report-${i}` }],
        messageOrigin: { kind: "agent", sourceThread: { backend: "codex", threadId: `worker-${i % 3}` } },
      });
      await post(0);
      await drainQueueTicks();
      expect(steer).toHaveBeenCalledTimes(1);
      steer.mockClear();
      const rejected = path.endsWith("rejection");
      const release = createDeferred<void>();
      if (rejected) {
        steer.mockImplementationOnce(async () => {
          if (path === "late rejection") await release.promise;
          throw new Error("cannot steer a compact turn");
        });
      } else if (path === "live item") {
        await compact("item/started");
      } else {
        registry.setThreadAutoCompactionReader(() => ({ threadId: SESSION_ID, turnId, phase: "compacting", via: "steer" }));
      }
      const ids = Array.from({ length: 23 }, (_, i) => i + 1);
      await Promise.all(ids.map(post));
      await drainQueueTicks();
      if (path === "live item") await compact("item/completed", "previous");
      await drainQueueTicks();
      expect(steer).toHaveBeenCalledTimes(rejected ? 1 : 0);
      steer.mockClear();
      if (path === "owner phase") {
        registry.setThreadAutoCompactionReader(() => undefined);
        await registry.publishLocalEvent({ ...target, notification: {
          method: "thread/autoCompaction/updated", params: { threadId: SESSION_ID, phase: "armed" },
        } });
      } else {
        await compact("item/completed");
      }
      release.resolve();
      await drainQueueTicks();
      await drainQueueTicks();
      // Only provider-accepted batches count. A rejection must restore the original members.
      const batches = steer.mock.calls.map(([call]) => call.input.flatMap(part => part.type === "text" ? [part.text] : []));
      expect(batches.map(batch => batch.filter(text => text.startsWith("report-")).length)).toEqual([20, 3]);
      expect(batches.flat().filter(text => text.startsWith("report-"))).toEqual(ids.map(i => `report-${i}`));
      expect(batches[0]![1]).toContain("worker-1");
      expect(batches[0]![1]).toContain(new Date(1001).toISOString());
      await compact("item/completed");
      await post(24);
      await drainQueueTicks();
      expect(steer).toHaveBeenCalledTimes(3);
      expect(queue.getQueuedEntries(target)).toEqual([]);
      expect(start).not.toHaveBeenCalled();
    },
  );

  it.each(["initial admission", "RPC admission", "late rejection"] as const)(
    "refuses a stale Codex steer when a replacement turn compacts at %s",
    async (phase) => {
      const { registry, codexClient } = await codexSteerFixture();
      const target = { backend: "codex" as const, threadId: SESSION_ID };
      const start = async (id: string) => {
        await codexClient.emit({
          method: "turn/started",
          params: { threadId: SESSION_ID, turn: { id, status: "inProgress", output: [] } },
        });
      };
      const replace = async () => {
        await completeTurn(registry, "codex", SESSION_ID, "old");
        await start("replacement");
        registry.setThreadAutoCompactionReader(() => ({
          threadId: SESSION_ID, phase: "compacting", turnId: "replacement", via: "start",
        }));
      };
      await start("old");
      if (phase === "initial admission") await replace();
      const rpc = vi.fn(async () => ({ threadId: SESSION_ID, turnId: "old" }));
      vi.spyOn(codexClient, "steerTurn").mockImplementationOnce(async (params) => {
        await replace();
        if (phase === "late rejection") throw new Error("cannot steer a compact turn");
        const { admitSteer } = params as { admitSteer?: (submit: typeof rpc) => ReturnType<typeof rpc> };
        return admitSteer ? admitSteer(rpc) : rpc();
      });
      await expect(registry.steerTurn({
        ...target, expectedTurnId: "old", requestId: "old-request",
        input: [{ type: "text", text: "Only for the original turn" }],
      })).rejects.toThrow(/expected active turn id .*old.*found .*replacement/);
      expect(rpc).not.toHaveBeenCalled();
      expect(registryTurnQueue(registry).getQueuedEntries(target)).toEqual([]);
    },
  );

  it.each(["automation", "composer", "provider rejection", "queued rejection", "RPC admission"] as const)("queues a Codex steer through compact completion (%s)", async (source) => {
    const { registry, codexClient } = await codexSteerFixture();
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

    const target = { backend: "codex" as const, threadId: SESSION_ID };
    const turnId = "codex-compact-turn-1";
    const rejected = source === "provider rejection" || source === "queued rejection";
    const rpc = vi.fn(async () => ({ threadId: SESSION_ID, turnId }));
    if (rejected || source === "RPC admission") {
      await codexClient.emit({
        method: "turn/started",
        params: { threadId: SESSION_ID, turn: { id: turnId, status: "inProgress", output: [] } },
      });
      if (rejected) {
        steerSpy.mockRejectedValueOnce(new Error("json-rpc error (-32600): cannot steer a compact turn"));
      } else {
        steerSpy.mockImplementationOnce(async (params) => {
          registry.setThreadAutoCompactionReader(() => ({ threadId: SESSION_ID, phase: "compacting", turnId, via: "start" }));
          const { admitSteer } = params as { admitSteer?: (submit: typeof rpc) => ReturnType<typeof rpc> };
          return admitSteer ? admitSteer(rpc) : rpc();
        });
      }
    } else {
      expect((await registry.compactThread(target)).turnId).toBe(turnId);
      expect(registry.isActiveTurnCompacting(target)).toBe(true);
    }

    const settings = {
      executionMode: "default" as const,
      collaborationMode: { mode: "plan" as const },
      model: "gpt-5",
      serviceTier: "priority",
      reasoningEffort: "high",
      fastMode: true,
    };
    const input = [{ type: "text" as const, text: "After Codex compact" }];
    if (source === "automation" || source === "queued rejection") {
      const submitted = await registry.submitTurnIfIdle({
        ...target,
        input,
        origin: "automation",
        joinRunningTurn: true,
        messageOrigin: { kind: "pwragent", dependencyId: "dep-codex-compact" },
      });
      expect(submitted.status).toBe("queued");
    } else {
      const request = {
        ...target, input, expectedTurnId: turnId, requestId: "composer",
        fallback: { displayText: input[0].text, turn: { ...settings, input } },
      };
      const receipt = await registry.steerTurn(request);
      expect(receipt).toMatchObject({ disposition: "queued", queueEntryId: expect.any(String) });
      expect(await registry.steerTurn(request)).toEqual(receipt);
      expect(registryTurnQueue(registry).getQueuedEntries(target)).toMatchObject([{ ...settings, input }]);
    }

    await drainQueueTicks();
    expect(startedFollowUps).toEqual([]);
    expect(registryTurnQueue(registry).getQueuedEntries(target)).toMatchObject([{ delivery: "queued-steer" }]);
    expect(rpc).not.toHaveBeenCalled();
    const attempts = rejected || source === "RPC admission" ? 1 : 0;
    registryTurnQueue(registry).scheduleThreadDrain(target);
    await drainQueueTicks();
    expect(steerSpy).toHaveBeenCalledTimes(attempts);

    await codexClient.emit({
      method: "turn/completed",
      params: {
        threadId: SESSION_ID,
        turnId,
        turn: { id: turnId, status: "completed", output: [] },
      },
    });
    await waitForCondition(() => startedFollowUps.length === 1);
    expect(startedFollowUps).toEqual(["After Codex compact"]);
    expect(steerSpy).toHaveBeenCalledTimes(attempts);
    expect(registry.isActiveTurnCompacting(target)).toBe(false);
    await expect(registry.steerTurn({
      ...target,
      expectedTurnId: "codex-followup",
      requestId: "next-steer",
      input: [{ type: "text", text: "New guidance" }],
    })).resolves.toMatchObject({ disposition: "steered", turnId: "codex-followup" });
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

    await expect(client.steerSession({
      sessionId: SESSION_ID, expectedTurnId: "turn-1", text: "During handoff",
      content: [{ type: "text", text: "During handoff" }],
      interjectionId: "during-handoff", rejectIfCompacting: true,
    })).rejects.toThrow("The Antigravity turn is compacting and cannot accept steering");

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
      rejectIfCompacting: true,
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

  it("refuses queued Grok steering in AcpAgentClient while a /compact prompt is active", async () => {
    const session = sessionFixture(GROK, {
      agentSessionId: "grok-proto-1",
      availableCommands: [{ name: "compact", backend: GROK, scope: "session", source: "provider" }],
    });
    const store = createAcpSessionStoreMock([session]);

    const compactPrompt = createDeferred<{ stopReason: string }>();
    let interjectCalls = 0;
    const transport = new FakeAcpAgentTransport({
      initialize: {
        protocolVersion: 1,
        agentInfo: { name: "grok", version: "0.1.0" },
        agentCapabilities: { loadSession: true },
      },
    });
    const baseRequest = transport.request.bind(transport);
    transport.request = async (method, params, timeoutMs) => {
      if (method === "session/prompt") {
        return await compactPrompt.promise;
      }
      if (method === "_x.ai/interject") {
        interjectCalls += 1;
        return { status: "queued" };
      }
      return await baseRequest(method, params, timeoutMs);
    };

    const client = new AcpAgentClient({
      backendId: GROK,
      transport,
      store,
      supportsTurnSteering: true,
    });
    clients.push(client);
    await client.initialize();

    await client.startPrompt({
      sessionId: SESSION_ID,
      turnId: "grok-compact-1",
      prompt: "/compact",
    });
    expect(client.isSessionCompacting(SESSION_ID)).toBe(true);

    await expect(client.steerSession({
      sessionId: SESSION_ID,
      expectedTurnId: "grok-compact-1",
      text: "Follow up during Grok compaction",
      content: [{ type: "text", text: "Follow up during Grok compaction" }],
      interjectionId: "grok-steer-1",
      rejectIfCompacting: true,
    })).rejects.toThrow("The Grok turn is compacting and cannot accept steering");
    expect(interjectCalls).toBe(0);

    compactPrompt.resolve({ stopReason: "end_turn" });
    await waitForCondition(() => store.getSession(GROK, SESSION_ID)?.status === "idle");
    expect(client.isSessionCompacting(SESSION_ID)).toBe(false);
  });

  it("does not leak activeClaudeCompactionTurns when a Claude /compact turn finishes before startTurn resolves or on close", async () => {
    const { registry, claudeBackend } = stubClaudeRegistry();
    const compactionMap = (
      registry as unknown as { activeClaudeCompactionTurns: Map<string, string> }
    ).activeClaudeCompactionTurns;

    // Fast-completing turns across n = 10, 20, 40 threads: turn/completed arrives
    // before claudeBackend.startTurn resolves.
    for (const n of [10, 20, 40]) {
      for (let i = 0; i < n; i += 1) {
        const threadId = `claude-fast-${n}-${i}`;
        const turnId = `claude-compact-turn-${n}-${i}`;
        claudeBackend.startTurn = vi.fn(async () => {
          void registry.publishLocalEvent({
            backend: "claude",
            notification: {
              method: "turn/started",
              params: { threadId, turn: { id: turnId } },
            },
          });
          void registry.publishLocalEvent({
            backend: "claude",
            notification: {
              method: "turn/completed",
              params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
            },
          });
          await flushAsync();
          return { backend: "claude" as const, threadId, turnId };
        });

        await registry.startTurn({
          backend: "claude",
          threadId,
          input: [{ type: "text", text: "/compact" }],
        });
      }
      expect(compactionMap.size).toBe(0);
    }

    // Active compaction turn still running when registry closes must also clear.
    claudeBackend.startTurn = vi.fn(async ({ threadId }) => {
      const turnId = `claude-live-compact-${threadId}`;
      void registry.publishLocalEvent({
        backend: "claude",
        notification: {
          method: "turn/started",
          params: { threadId, turn: { id: turnId } },
        },
      });
      return { backend: "claude" as const, threadId, turnId };
    });
    await registry.startTurn({
      backend: "claude",
      threadId: "claude-close-check",
      input: [{ type: "text", text: "/compact" }],
    });
    expect(compactionMap.size).toBe(1);
    await registry.close();
    expect(compactionMap.size).toBe(0);
  });

  it("short-circuits listBackends and steerSession while compacting at n = 10, 20, 40 queued wakes and retries", async () => {
    for (const n of [10, 20, 40]) {
      const { registry, claudeBackend } = stubClaudeRegistry();
      const listBackendsSpy = vi.spyOn(registry, "listBackends");
      const steerSpy = vi.spyOn(claudeBackend, "steerTurn");
      const threadId = `claude-scale-${n}`;
      const turnId = `claude-compact-${n}`;
      claudeBackend.startTurn = vi.fn(async () => {
        void registry.publishLocalEvent({
          backend: "claude",
          notification: {
            method: "turn/started",
            params: { threadId, turn: { id: turnId } },
          },
        });
        return { backend: "claude" as const, threadId, turnId };
      });
      await registry.startTurn({
        backend: "claude",
        threadId,
        input: [{ type: "text", text: "/compact" }],
      });
      listBackendsSpy.mockClear();
      steerSpy.mockClear();

      for (let i = 0; i < n; i += 1) {
        await registry.submitTurnIfIdle({
          backend: "claude",
          threadId,
          input: [{ type: "text", text: `Wake ${i}` }],
          origin: "automation",
          joinRunningTurn: true,
          messageOrigin: { kind: "pwragent", dependencyId: `dep-${i}` },
        });
      }
      await flushAsync();
      expect(listBackendsSpy).toHaveBeenCalledTimes(0);
      expect(steerSpy).toHaveBeenCalledTimes(0);

      // Held queued-steer retry while compacting must also short-circuit before listBackends.
      const queue = registryTurnQueue(registry);
      const held = await queue.submitHeld(
        {
          backend: "claude",
          threadId,
          input: [{ type: "text", text: "Previously held wake" }],
          origin: "automation",
          delivery: "queued-steer",
        },
        "Prior hard failure",
      );
      for (let i = 0; i < Math.min(n, 10); i += 1) {
        const result = await registry.releaseQueuedTurnWithDisposition(held.entry.id);
        expect(result).toEqual({ queueEntryId: held.entry.id, disposition: "busy" });
      }
      expect(listBackendsSpy).toHaveBeenCalledTimes(0);
      expect(steerSpy).toHaveBeenCalledTimes(0);

      await registry.publishLocalEvent({
        backend: "claude",
        notification: {
          method: "turn/completed",
          params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
        },
      });
      await registry.close();
      registries.pop();
    }
  });

  it("matches the naive join/trim oracle for isClaudeCompactTurnInput across arbitrary multi-part inputs", () => {
    const naiveOracle = (input: ReadonlyArray<{ type: "text"; text: string } | { type: "image"; url: string }>): boolean => {
      if (input.length === 0 || !input.every((item) => item.type === "text")) return false;
      const text = input.map((item) => item.text).join("\n").trim();
      return /^\/compact(?:\s|$)/i.test(text);
    };

    const textToken = fc.oneof(
      fc.constant(""),
      fc.constant("   "),
      fc.constant("\n\t "),
      fc.constant("/compact"),
      fc.constant("/COMPACT"),
      fc.constant("  /compact"),
      fc.constant("/compact focus"),
      fc.constant("/comp"),
      fc.constant("act"),
      fc.constant("/compactness"),
      fc.string({ maxLength: 24 }),
    );
    const inputArb = fc.array(
      fc.oneof(
        textToken.map((text) => ({ type: "text" as const, text })),
        fc.constant({ type: "image" as const, url: "pwragent-image:test" }),
      ),
      { maxLength: 6 },
    );

    fc.assert(
      fc.property(inputArb, (input) => {
        expect(isClaudeCompactTurnInput(input)).toBe(naiveOracle(input));
      }),
      { numRuns: 50 },
    );
  });

  it("model-based stateful hunt: never steers into active compaction, never holds on retryable steer races, and drains all queued wakes", async () => {
    type Action =
      | { kind: "start-normal" }
      | { kind: "start-compact"; fastComplete: boolean }
      | { kind: "enter-steered-compact" }
      | {
          kind: "submit-queued-steer";
          outcome:
            | "succeed"
            | "turn-finished"
            | "turn-cancelled"
            | "in-flight"
            | "compacting"
            | "too-many"
            | "cancelling"
            | "hard-error";
        }
      | { kind: "submit-queued-normal" }
      | { kind: "complete-active"; terminal: "completed" | "cancelled" }
      | { kind: "duplicate-stale-terminal" }
      | { kind: "release-held" };

    const actionArb: fc.Arbitrary<Action> = fc.oneof(
      fc.constant<Action>({ kind: "start-normal" }),
      fc.boolean().map<Action>((fastComplete) => ({ kind: "start-compact", fastComplete })),
      fc.constant<Action>({ kind: "enter-steered-compact" }),
      fc.constantFrom<Extract<Action, { kind: "submit-queued-steer" }>["outcome"]>(
        "succeed",
        "turn-finished",
        "turn-cancelled",
        "in-flight",
        "compacting",
        "too-many",
        "cancelling",
        "hard-error",
      ).map<Action>((outcome) => ({ kind: "submit-queued-steer", outcome })),
      fc.constant<Action>({ kind: "submit-queued-normal" }),
      fc.constantFrom<"completed" | "cancelled">("completed", "cancelled").map<Action>((terminal) => ({
        kind: "complete-active",
        terminal,
      })),
      fc.constant<Action>({ kind: "duplicate-stale-terminal" }),
      fc.constant<Action>({ kind: "release-held" }),
    );

    const scenarioArb = fc.record({
      backend: fc.constantFrom<"acp:antigravity" | "claude">("acp:antigravity", "claude"),
      actions: fc.array(actionArb, { minLength: 4, maxLength: 14 }),
    });

    await fc.assert(
      fc.asyncProperty(scenarioArb, async ({ backend, actions }) => {
        let turnSeq = 0;
        let wakeSeq = 0;
        let activeTurnId: string | undefined;
        let activeCompacting = false;
        let lastCompletedTurnId: string | undefined;
        let injectedHardError = false;
        let steeredWhileCompacting = 0;
        let nextSteerBehavior: Extract<Action, { kind: "submit-queued-steer" }>["outcome"] = "succeed";
        const deliveredTexts: string[] = [];
        const submittedTexts: string[] = [];
        const threadId = SESSION_ID;

        const throwForOutcome = (outcome: typeof nextSteerBehavior): never => {
          switch (outcome) {
            case "turn-finished":
              throw new Error("The Antigravity turn finished before steering was accepted");
            case "turn-cancelled":
              throw new Error("The active Antigravity turn was cancelled before steering was accepted");
            case "in-flight":
              throw new Error("Another Antigravity steering request is already in flight");
            case "compacting":
              throw new Error("The Antigravity turn is compacting and cannot accept steering");
            case "too-many":
              throw new Error("Claude has too many pending steer messages. Queue this message instead.");
            case "cancelling":
              throw new Error("The running prompt is being cancelled");
            case "hard-error":
              injectedHardError = true;
              throw new Error("Thread workspace is unavailable: /tmp/missing");
            default:
              throw new Error(`Unexpected outcome ${outcome}`);
          }
        };

        let registry: DesktopBackendRegistry;
        let finishTurnAtBackend: (terminal: "completed" | "cancelled") => Promise<void>;
        let claudeBackendStub: ClaudeBackendStub | undefined;
        let sessions: AcpSessionMetadata[] | undefined;

        if (backend === "acp:antigravity") {
          sessions = [sessionFixture("acp:antigravity", { availableCommands: COMPACT_COMMANDS })];
          const fixture = createKimiAcpRegistry({
            acpBackendId: "acp:antigravity",
            installedAgent: steerableAcpAgent("acp:antigravity"),
            sessionId: threadId,
            sessions,
            supportsTurnSteering: true,
            startPrompt: vi.fn((params: { turnId?: string; prompt?: string | Array<{ type: string; text?: string }> }) => {
              const turnId = params.turnId ?? `ag-turn-${++turnSeq}`;
              sessions![0]!.status = "active";
              activeTurnId = turnId;
              const promptText = typeof params.prompt === "string"
                ? params.prompt
                : (params.prompt?.map((p) => p.text ?? "").join("\n") ?? "");
              activeCompacting = promptText.trim().startsWith("/compact");
              if (!activeCompacting) deliveredTexts.push(promptText);
              return { sessionId: threadId, turnId };
            }),
            steerSession: vi.fn(async (params: { text: string; expectedTurnId?: string }) => {
              if (activeCompacting) steeredWhileCompacting += 1;
              const behavior = nextSteerBehavior;
              nextSteerBehavior = "succeed";
              if (behavior !== "succeed") {
                throwForOutcome(behavior);
              }
              deliveredTexts.push(params.text);
              return { delivery: "currentTurn" as const };
            }),
          });
          registry = fixture.registry;
          registries.push(registry);
          const acpClient = fixture.acpClient as unknown as {
            isSessionCompacting?: (sessionId: string) => boolean;
          };
          acpClient.isSessionCompacting = (sid) => sid === threadId && activeCompacting;
          finishTurnAtBackend = async (terminal) => {
            if (!activeTurnId) return;
            const endedTurnId = activeTurnId;
            sessions![0]!.status = "idle";
            activeTurnId = undefined;
            activeCompacting = false;
            lastCompletedTurnId = endedTurnId;
            await registry.publishLocalEvent({
              backend: ANTIGRAVITY,
              notification: terminal === "completed"
                ? {
                    method: "turn/completed",
                    params: { threadId, turnId: endedTurnId, turn: { id: endedTurnId, status: "completed", output: [] } },
                  }
                : {
                    method: "turn/cancelled",
                    params: { threadId, turnId: endedTurnId, turn: { id: endedTurnId, status: "cancelled" } },
                  },
            });
            await flushAsync();
          };
        } else {
          const stubbed = stubClaudeRegistry();
          registry = stubbed.registry;
          claudeBackendStub = stubbed.claudeBackend;
          claudeBackendStub.isSessionCompacting = (tid) => tid === threadId && activeCompacting;
          claudeBackendStub.startTurn = vi.fn(async (params: Parameters<ClaudeBackendStub["startTurn"]>[0]) => {
            const turnId = `cl-turn-${++turnSeq}`;
            const promptText = params.input.map((p) => p.text ?? "").join("\n");
            const compact = params.isCompactCommand === true || isClaudeCompactTurnInput(params.input as never);
            activeTurnId = turnId;
            activeCompacting = compact;
            if (!compact) deliveredTexts.push(promptText);
            void registry.publishLocalEvent({
              backend: "claude",
              notification: {
                method: "turn/started",
                params: { threadId, turn: { id: turnId } },
              },
            });
            return { backend: "claude" as const, threadId, turnId };
          });
          claudeBackendStub.steerTurn = vi.fn(async (params: unknown) => {
            const typed = params as { input: Array<{ type: string; text?: string }>; expectedTurnId: string };
            if (activeCompacting) steeredWhileCompacting += 1;
            const behavior = nextSteerBehavior;
            nextSteerBehavior = "succeed";
            if (behavior !== "succeed") {
              throwForOutcome(behavior);
            }
            deliveredTexts.push(typed.input.map((p) => p.text ?? "").join("\n"));
            return { threadId, turnId: typed.expectedTurnId, messageId: `msg-${++wakeSeq}` };
          });
          finishTurnAtBackend = async (terminal) => {
            if (!activeTurnId) return;
            const endedTurnId = activeTurnId;
            activeTurnId = undefined;
            activeCompacting = false;
            lastCompletedTurnId = endedTurnId;
            await registry.publishLocalEvent({
              backend: "claude",
              notification: terminal === "completed"
                ? {
                    method: "turn/completed",
                    params: { threadId, turnId: endedTurnId, turn: { id: endedTurnId, status: "completed", output: [] } },
                  }
                : {
                    method: "turn/cancelled",
                    params: { threadId, turnId: endedTurnId, turn: { id: endedTurnId, status: "cancelled" } },
                  },
            });
            await flushAsync();
          };
        }

        const queue = registryTurnQueue(registry);
        const compactionMap = (
          registry as unknown as { activeClaudeCompactionTurns: Map<string, string> }
        ).activeClaudeCompactionTurns;

        const assertInvariants = () => {
          expect(steeredWhileCompacting).toBe(0);
          const queued = queue.getQueuedEntries({ backend, threadId });
          if (!injectedHardError) {
            expect(queued.every((entry) => !entry.manualReleaseRequired)).toBe(true);
          }
          if (backend === "claude" && !activeCompacting) {
            expect(compactionMap.size).toBe(0);
          }
        };

        for (const action of actions) {
          switch (action.kind) {
            case "start-normal": {
              if (!activeTurnId && queue.getQueuedEntries({ backend, threadId }).length === 0) {
                await registry.startTurn({
                  backend,
                  threadId,
                  input: [{ type: "text", text: `normal-${turnSeq + 1}` }],
                });
                await flushAsync();
              }
              break;
            }
            case "start-compact": {
              if (!activeTurnId && queue.getQueuedEntries({ backend, threadId }).length === 0) {
                if (backend === "claude" && action.fastComplete && claudeBackendStub) {
                  const prevStart = claudeBackendStub.startTurn;
                  claudeBackendStub.startTurn = vi.fn(async () => {
                    const turnId = `cl-fast-compact-${++turnSeq}`;
                    await registry.publishLocalEvent({
                      backend: "claude",
                      notification: {
                        method: "turn/started",
                        params: { threadId, turn: { id: turnId } },
                      },
                    });
                    await registry.publishLocalEvent({
                      backend: "claude",
                      notification: {
                        method: "turn/completed",
                        params: { threadId, turnId, turn: { id: turnId, status: "completed", output: [] } },
                      },
                    });
                    lastCompletedTurnId = turnId;
                    await flushAsync();
                    return { backend: "claude" as const, threadId, turnId };
                  });
                  await registry.startTurn({
                    backend: "claude",
                    threadId,
                    input: [{ type: "text", text: "/compact" }],
                  });
                  claudeBackendStub.startTurn = prevStart;
                } else {
                  await registry.startTurn({
                    backend,
                    threadId,
                    input: [{ type: "text", text: "/compact" }],
                  });
                }
                await flushAsync();
              }
              break;
            }
            case "enter-steered-compact": {
              if (backend === ANTIGRAVITY && activeTurnId && !activeCompacting) {
                activeCompacting = true;
              }
              break;
            }
            case "submit-queued-steer": {
              const text = `wake-${++wakeSeq}`;
              submittedTexts.push(text);
              nextSteerBehavior = action.outcome;
              await registry.submitTurnIfIdle({
                backend,
                threadId,
                input: [{ type: "text", text }],
                origin: "automation",
                joinRunningTurn: true,
                messageOrigin: { kind: "pwragent", dependencyId: `dep-${wakeSeq}` },
              });
              await waitForCondition(() => !queue.hasDispatchInFlight({ backend, threadId }));
              await flushAsync();
              break;
            }
            case "submit-queued-normal": {
              const text = `queued-${++wakeSeq}`;
              submittedTexts.push(text);
              await queue.submit({
                backend,
                threadId,
                input: [{ type: "text", text }],
                origin: "manual",
              });
              await waitForCondition(() => !queue.hasDispatchInFlight({ backend, threadId }));
              await flushAsync();
              break;
            }
            case "complete-active": {
              await finishTurnAtBackend(action.terminal);
              await waitForCondition(() => !queue.hasDispatchInFlight({ backend, threadId }));
              await flushAsync();
              break;
            }
            case "duplicate-stale-terminal": {
              if (lastCompletedTurnId) {
                await registry.publishLocalEvent({
                  backend,
                  notification: {
                    method: "turn/completed",
                    params: {
                      threadId,
                      turnId: lastCompletedTurnId,
                      turn: { id: lastCompletedTurnId, status: "completed", output: [] },
                    },
                  },
                });
                await flushAsync();
              }
              break;
            }
            case "release-held": {
              const held = queue.getQueuedEntries({ backend, threadId }).find((e) => e.manualReleaseRequired);
              if (held) {
                nextSteerBehavior = "succeed";
                const res = await registry.releaseQueuedTurnWithDisposition(held.id);
                if (activeCompacting && held.delivery === "queued-steer") {
                  expect(res.disposition).toBe("busy");
                }
                await waitForCondition(() => !queue.hasDispatchInFlight({ backend, threadId }));
                await flushAsync();
              }
              break;
            }
          }
          assertInvariants();
        }

        // Drain everything to idle and verify eventual liveness (no stuck entries).
        nextSteerBehavior = "succeed";
        for (let guard = 0; guard < 30; guard += 1) {
          if (activeTurnId) {
            await finishTurnAtBackend("completed");
          }
          const held = queue.getQueuedEntries({ backend, threadId }).find((e) => e.manualReleaseRequired);
          if (held) {
            await registry.releaseQueuedTurnWithDisposition(held.id);
          }
          await waitForCondition(() => !queue.hasDispatchInFlight({ backend, threadId }));
          await flushAsync();
          if (!activeTurnId && queue.getQueuedEntries({ backend, threadId }).length === 0) {
            break;
          }
        }

        expect(activeTurnId).toBeUndefined();
        expect(queue.getQueuedEntries({ backend, threadId })).toEqual([]);
        expect(steeredWhileCompacting).toBe(0);
        if (backend === "claude") {
          expect(compactionMap.size).toBe(0);
        }
        // Every submitted wake/queued text must appear in at least one delivered prompt
        // (queued entries may be combined into a single prompt).
        const allDelivered = deliveredTexts.join("\n");
        for (const text of submittedTexts) {
          expect(allDelivered).toContain(text);
        }

        await registry.close();
        registries.pop();
      }),
      { numRuns: Number(process.env.MBT_RUNS ?? 5) },
    );
  }, process.env.MBT_RUNS ? 60_000 : 15_000);
});
