import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import {
  DesktopAutomationService,
  replayCandidateLimitPerSource,
} from "../automations/desktop-automation-service";
import { HeadlessAutomationRunner } from "../automations/automation-runner";
import { AutomationStore } from "../storage/automation-store";
import { StateDb } from "../state/state-db";
import { RUNTIME_LEASE_RETRY_MS } from "../runtime-lease-retry";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const automationLoggerMock = vi.hoisted(() => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));

vi.mock("../log", () => ({
  getMainLogger: vi.fn(() => automationLoggerMock),
}));

let stateDb: StateDb;
let store: AutomationStore;
let publishedEvents: AgentEvent[];
let registryListeners: Array<(event: AgentEvent) => void | Promise<void>>;
let registry: DesktopBackendRegistry;

beforeEach(() => {
  stateDb = openInMemoryStateDb();
  store = new AutomationStore(stateDb);
  publishedEvents = [];
  registryListeners = [];
  registry = {
    canStartThreadTurnImmediately: vi.fn(() => true),
    cancelQueuedTurn: vi.fn(),
    submitTurn: vi.fn(async (entry) => ({
      status: "started" as const,
      entry: {
        ...entry,
        id: entry.id ?? "queue-1",
        createdAt: entry.createdAt ?? 1_000,
      },
      turnId: "turn-1",
    })),
    updateQueuedTurnInput: vi.fn(),
    readThread: vi.fn(async ({ threadId }: { threadId: string }) => ({
      backend: "codex",
      fetchedAt: 1_000,
      threadId,
      replay: {
        entries: [
          {
            id: "rollout-user",
            role: "user",
            text: "Automation prompt",
            type: "message",
          },
          {
            id: "rollout-assistant",
            role: "assistant",
            text: "Rollout result",
            type: "message",
          },
        ],
        messages: [],
        pagination: {
          supportsPagination: false,
          hasPreviousPage: false,
        },
      },
    })),
    startAutomationHeadlessTurn: vi.fn(async (params) => ({
      backend: params.backend,
      headlessThreadId: "headless-thread-1",
      queueEntryId: `headless:${params.automationRunId}`,
      threadId: params.agentThreadId,
      turnId: "turn-1",
    })),
    getThreadAgentMetadata: vi.fn(async () => ({
      name: "Automation Agent",
      instructionLineCount: 0,
      instructionsTooLong: false,
      updatedAt: 1_000,
    })),
    onEvent: vi.fn((listener) => {
      registryListeners.push(listener);
      return () => {
        registryListeners = registryListeners.filter((entry) => entry !== listener);
      };
    }),
    publishLocalEvent: vi.fn(async (event: AgentEvent) => {
      publishedEvents.push(event);
    }),
    setAutomationInspectionHandler: vi.fn(),
  } as unknown as DesktopBackendRegistry;
});

afterEach(() => {
  stateDb.close();
});

describe("DesktopAutomationService", () => {
  it("creates automations, lists them, and publishes thread automation updates", async () => {
    const service = new DesktopAutomationService({ registry, store });

    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: {
        kind: "interval",
        every: 5,
        unit: "minutes",
      },
    });

    expect(created.automation).toMatchObject({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      backlogPolicy: "coalesce",
      status: "enabled",
    });
    expect(service.list({ backend: "codex", threadId: "thread-1" }).automations)
      .toEqual([expect.objectContaining({ id: created.automation.id })]);
    expect(publishedEvents).toContainEqual({
      backend: "codex",
      notification: {
        method: "thread/automations/updated",
        params: { threadId: "thread-1" },
      },
    });
  });

  it("rejects new automations targeting ordinary work threads", async () => {
    registry.getThreadAgentMetadata = vi.fn(async () => undefined);
    const service = new DesktopAutomationService({ registry, store });

    await expect(
      service.create({
        backend: "codex",
        threadId: "thread-1",
        name: "Check email",
        taskPrompt: "Check mail",
        schedule: {
          kind: "interval",
          every: 5,
          unit: "minutes",
        },
      }),
    ).rejects.toThrow("Automations must be attached to an Agent thread.");
  });

  it("runs automations now through the headless automation runner", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: {
        kind: "weekdays",
        timeOfDay: { hour: 9, minute: 0 },
      },
    });

    await expect(
      service.runNow({ automationId: created.automation.id }),
    ).resolves.toMatchObject({
      queueStatus: "started",
      turnId: "turn-1",
      run: expect.objectContaining({
        trigger: "manual",
        status: "running",
      }),
    });
    expect(registry.startAutomationHeadlessTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        agentThreadId: "thread-1",
        automationName: "Check email",
        automationRunId: expect.any(String),
        input: expect.arrayContaining([
          expect.objectContaining({
            text: expect.stringContaining("Check mail"),
            type: "text",
          }),
        ]),
      }),
    );
    expect(registry.submitTurn).not.toHaveBeenCalled();
    // Agent-context-only automations keep the legacy binding broadcast.
    expect(registry.startAutomationHeadlessTurn).toHaveBeenCalledWith(
      expect.objectContaining({ suppressBindingBroadcast: false }),
    );
  });

  it("suppresses the binding broadcast for automations that reply to their source", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Incident triage",
      taskPrompt: "Summarize the incident",
      schedule: {
        kind: "weekdays",
        timeOfDay: { hour: 9, minute: 0 },
      },
      outputActions: [
        { id: "agent-context", kind: "agent_context" },
        {
          id: "reply-source",
          kind: "source_message",
          destination: "source_channel",
        },
      ],
    });

    await service.runNow({ automationId: created.automation.id });

    // The source_message action delivers to the source conversation directly,
    // so the messaging controller must skip the legacy broadcast to avoid a
    // double-post on bindings that are also the source.
    expect(registry.startAutomationHeadlessTurn).toHaveBeenCalledWith(
      expect.objectContaining({ suppressBindingBroadcast: true }),
    );
  });

  it("forwards automation execution profile overrides to headless starts", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: {
        kind: "weekdays",
        timeOfDay: { hour: 9, minute: 0 },
      },
      executionProfile: {
        cwd: "/tmp/incident-bot",
        executionMode: "full-access",
        model: "gpt-5.4",
        reasoningEffort: "high",
        serviceTier: "priority",
        fastMode: true,
        mcpAllowlist: ["datadog"],
        toolAllowlist: ["get_metrics"],
      },
    });

    await service.runNow({ automationId: created.automation.id });

    expect(registry.startAutomationHeadlessTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: "/tmp/incident-bot",
        executionMode: "full-access",
        model: "gpt-5.4",
        reasoningEffort: "high",
        serviceTier: "priority",
        fastMode: true,
        mcpAllowlist: ["datadog"],
        toolAllowlist: ["get_metrics"],
      }),
    );
  });

  it("matchesInboundEvent is a side-effect-free predicate over inbound triggers", async () => {
    const service = new DesktopAutomationService({ registry, store });
    await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Datadog alert triage",
      taskPrompt: "Investigate.",
      triggers: [
        {
          id: "datadog-error",
          kind: "inbound_message",
          conversation: { channel: "slack", conversationId: "C123" },
          textFilter: { mode: "contains", text: "ERROR" },
        },
      ],
    });
    const event = (text: string, conversationId = "C123") =>
      ({
        id: "slack-text",
        kind: "text" as const,
        actor: { platformUserId: "U1", isBot: false },
        channel: {
          channel: "slack" as const,
          conversation: { id: conversationId, kind: "channel" as const },
        },
        receivedAt: 1,
        text,
      });

    expect(service.matchesInboundEvent(event("ERROR api latency"))).toBe(true);
    // Text filter misses, wrong channel, and non-text events do not match.
    expect(service.matchesInboundEvent(event("all good"))).toBe(false);
    expect(service.matchesInboundEvent(event("ERROR", "C999"))).toBe(false);
    // Predicate must not have created any runs.
    const [automation] = service.list({ backend: "codex", threadId: "thread-1" })
      .automations;
    expect(store.listRunsForAutomation(automation!.id)).toHaveLength(0);
  });

  it("starts inbound-triggered runs from matching messaging events", async () => {
    const service = new DesktopAutomationService({ registry, store });
    await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Datadog alert triage",
      taskPrompt: "Investigate the alert.",
      triggers: [
        {
          id: "datadog-error",
          kind: "inbound_message",
          name: "Datadog ERROR",
          conversation: {
            channel: "slack",
            conversationId: "C123",
          },
          sender: {
            platformUserId: "B123",
            isBot: true,
          },
          textFilter: {
            mode: "contains",
            text: "ERROR",
          },
        },
      ],
      outputActions: [
        { id: "agent-context", kind: "agent_context" },
        {
          id: "slack-thread",
          kind: "source_message",
          destination: "source_thread",
          broadcast: true,
        },
      ],
    });

    await expect(
      service.handleMessagingInboundEvent({
        id: "slack-text:local",
        kind: "text",
        actor: {
          platformUserId: "B123",
          displayName: "Datadog",
          isBot: true,
        },
        channel: {
          channel: "slack",
          conversation: {
            id: "C123",
            kind: "channel",
            title: "alerts",
          },
        },
        receivedAt: 2_000,
        routingState: {
          opaque: {
            channelId: "C123",
            ts: "1712023032.123456",
          },
        },
        text: "ERROR api latency high",
      }),
    ).resolves.toBe(true);

    const [run] = store.listRunsForAutomation(
      service.list({ backend: "codex", threadId: "thread-1" }).automations[0]!.id,
    );
    expect(run).toMatchObject({
      trigger: "inbound_message",
      status: "running",
      source: {
        sourceEventKey: "slack:C123:1712023032.123456::B123",
        matchedTriggerId: "datadog-error",
        message: {
          text: "ERROR api latency high",
        },
      },
    });
    expect(registry.startAutomationHeadlessTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        automationName: "Datadog alert triage",
        suppressBindingBroadcast: true,
        input: expect.arrayContaining([
          expect.objectContaining({
            text: expect.stringContaining("Inbound source message:"),
          }),
        ]),
      }),
    );
  });

  it("suppresses the binding broadcast for agent-only inbound automations", async () => {
    const service = new DesktopAutomationService({ registry, store });
    await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Silent inbound triage",
      taskPrompt: "Just note it.",
      triggers: [
        {
          id: "silent-error",
          kind: "inbound_message",
          name: "Silent ERROR",
          conversation: { channel: "slack", conversationId: "C999" },
          textFilter: { mode: "contains", text: "ERROR" },
        },
      ],
      // agent_only: no source_message/messaging_target action. Inbound
      // automations are still governed by the editor's destination choice, so
      // the legacy broadcast must be suppressed to honor "no message back".
      outputActions: [{ id: "agent-context", kind: "agent_context" }],
    });

    await expect(
      service.handleMessagingInboundEvent({
        id: "slack-text:silent",
        kind: "text",
        actor: { platformUserId: "U999", isBot: false },
        channel: {
          channel: "slack",
          conversation: { id: "C999", kind: "channel", title: "alerts" },
        },
        receivedAt: 2_000,
        routingState: { opaque: { channelId: "C999", ts: "1712023099.000001" } },
        text: "ERROR something happened",
      }),
    ).resolves.toBe(true);

    expect(registry.startAutomationHeadlessTurn).toHaveBeenCalledWith(
      expect.objectContaining({ suppressBindingBroadcast: true }),
    );
  });

  it("records the submitted automation prompt when a run starts", async () => {
    const service = new DesktopAutomationService({ registry, store });
    service.start();
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check weather",
      taskPrompt: "Check weather in Aberdeen, NJ 07747",
      schedule: {
        kind: "interval",
        every: 5,
        unit: "minutes",
      },
    });
    const runNow = await service.runNow({ automationId: created.automation.id });

    await Promise.all(
      registryListeners.map((listener) =>
        listener({
          backend: "codex",
          notification: {
            method: "thread/turnQueue/updated",
            params: {
              threadId: "thread-1",
              queueEntryId: runNow.queueEntryId ?? "headless:run-1",
              origin: "automation",
              status: "started",
              automationRunId: runNow.run.id,
              automationName: "Check weather",
              backendThreadId: "headless-thread-1",
              turnId: "turn-1",
            },
          },
        } as AgentEvent),
      ),
    );

    expect(store.getRunArtifact(runNow.run.id)).toMatchObject({
      transcriptEvents: expect.arrayContaining([
        expect.objectContaining({
          kind: "invocation",
          text: expect.stringContaining("Check weather in Aberdeen, NJ 07747"),
          metadata: expect.objectContaining({
            automationName: "Check weather",
            backendThreadId: "headless-thread-1",
            backendTurnId: "turn-1",
            scheduleSummary: "every 5 minutes",
          }),
        }),
      ]),
    });
  });

  it("reports a timed-out run once, even when its interrupted turn ends later", async () => {
    const timers: Array<{ delayMs: number; callback: () => void }> = [];
    (registry as unknown as { interruptTurn: unknown }).interruptTurn = vi.fn(async () => undefined);
    const service = new DesktopAutomationService({
      registry,
      store,
      scheduler: {
        setTimer: ((callback: () => void, delayMs: number) => {
          timers.push({ callback, delayMs });
          return timers.length as unknown as ReturnType<typeof setTimeout>;
        }) as unknown as typeof setTimeout,
        clearTimer: () => undefined,
        runner: new HeadlessAutomationRunner(registry),
      },
    });
    service.start();
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Hangs",
      taskPrompt: "Hang",
      schedule: { kind: "interval", every: 1, unit: "hours" },
      runTimeoutMs: 15 * 60 * 1000,
    });
    const runNow = await service.runNow({ automationId: created.automation.id });
    const timeout = timers.find((timer) => timer.delayMs === 15 * 60 * 1000);
    expect(timeout).toBeDefined();
    timeout!.callback();
    await vi.waitFor(() =>
      expect(store.getRun(runNow.run.id)?.failureReason).toBe("timed_out"));
    const failureUpdates = () => publishedEvents.filter((event) =>
      event.notification.method === "automation/run/updated"
      && (event.notification.params as { runId?: string }).runId === runNow.run.id
      && (event.notification.params as { status?: string }).status === "failed");
    await vi.waitFor(() => expect(failureUpdates()).toHaveLength(1));
    expect(registry.interruptTurn).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "headless-thread-1",
      turnId: "turn-1",
    });

    await Promise.all(
      registryListeners.map((listener) =>
        listener({
          backend: "codex",
          notification: {
            method: "thread/turnQueue/updated",
            params: {
              threadId: "thread-1",
              queueEntryId: runNow.queueEntryId ?? "headless:run-1",
              origin: "automation",
              status: "terminal",
              terminalStatus: "turn/cancelled",
              automationRunId: runNow.run.id,
              finalText: "Partial output",
              turnId: "turn-1",
            },
          },
        } as AgentEvent),
      ),
    );
    expect(failureUpdates()).toHaveLength(1);
    expect(store.getRunArtifact(runNow.run.id)?.finalText).toBeUndefined();
  });

  it("captures run usage from pricing events through one debounced write", async () => {
    vi.useFakeTimers();
    const setRunUsage = vi.spyOn(store, "setRunUsage");
    const service = new DesktopAutomationService({ registry, store });
    // The registry-event subscription lives in start() — the boot path calls
    // it; a service that was never started hears no pricing events.
    service.start();
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: { kind: "interval", every: 5, unit: "minutes" },
    });
    const runNow = await service.runNow({ automationId: created.automation.id });

    // Bind the backend turn id to the run the way the live app does.
    await Promise.all(
      registryListeners.map((listener) =>
        listener({
          backend: "codex",
          notification: {
            method: "thread/turnQueue/updated",
            params: {
              threadId: "thread-1",
              queueEntryId: runNow.queueEntryId ?? "headless:run-1",
              origin: "automation",
              status: "started",
              automationRunId: runNow.run.id,
              backendThreadId: "headless-thread-1",
              turnId: "turn-1",
            },
          },
        } as AgentEvent),
      ),
    );

    // The registry nests readThreadPricing's result under `pricing` — the
    // capture must read that real shape, not a flattened `lines` array.
    // Partial ThreadUsageLineRecord: only the fields the capture reads.
    // Each event carries the whole thread's ledger, so a long thread's
    // earlier turns ride along with the run's own.
    const earlierTurns = Array.from({ length: 2_000 }, (_, index) => ({
      scope: "turn",
      turnId: `earlier-turn-${index}`,
      totalCostMicros: 1,
    }));
    const pricingEvent = (totalCostMicros: number): AgentEvent =>
      ({
        backend: "codex",
        notification: {
          method: "thread/pricing/updated",
          params: {
            threadId: "thread-1",
            pricing: {
              summaries: [],
              lines: [
                ...earlierTurns,
                {
                  scope: "turn",
                  turnId: "turn-1",
                  model: "gpt-5",
                  uncachedInputTokens: 1_000,
                  cachedInputTokens: 2_000,
                  outputTokens: 300,
                  reasoningOutputTokens: 100,
                  totalTokens: 3_300,
                  totalCostMicros,
                  currency: "USD",
                },
              ],
            },
          },
        },
      }) as unknown as AgentEvent;

    // A streaming turn re-emits cumulative snapshots: two identical events,
    // then a newer total. Only the newest snapshot may reach sqlite, and only
    // after the flush window — the write must not scale with event count.
    // Nor may the reads scale with the ledger: one run lookup per event.
    const perTurnLookups = [
      vi.spyOn(store, "findRunningRunByBackendTurnId"),
      vi.spyOn(store, "findRunByBackendTurnId"),
    ];
    const batchedLookups = vi.spyOn(store, "findRunsByBackendTurnIds");
    for (const totalCostMicros of [100_000, 100_000, 123_456]) {
      await Promise.all(
        registryListeners.map((listener) => listener(pricingEvent(totalCostMicros))),
      );
    }
    expect(batchedLookups).toHaveBeenCalledTimes(3);
    expect(perTurnLookups.map((spy) => spy.mock.calls.length)).toEqual([0, 0]);
    expect(setRunUsage).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(setRunUsage).toHaveBeenCalledTimes(1);

    const [run] = store.listRunsForAutomation(created.automation.id, 1);
    expect(run?.usage).toEqual({
      model: "gpt-5",
      uncachedInputTokens: 1_000,
      cachedInputTokens: 2_000,
      outputTokens: 300,
      reasoningOutputTokens: 100,
      totalTokens: 3_300,
      totalCostMicros: 123_456,
      currency: "USD",
    });

    // A re-emitted, unchanged snapshot after the flush schedules nothing.
    await Promise.all(
      registryListeners.map((listener) => listener(pricingEvent(123_456))),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(setRunUsage).toHaveBeenCalledTimes(1);

    store.markRunTerminal({ runId: runNow.run.id, status: "completed" });
    await Promise.all(
      registryListeners.map((listener) => listener(pricingEvent(130_000))),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(setRunUsage).toHaveBeenCalledTimes(2);
    expect(store.getRun(runNow.run.id)).toMatchObject({
      status: "completed",
      usage: { totalCostMicros: 130_000 },
    });

    service.dispose();
    vi.useRealTimers();
  });

  it.each([
    { pruned: false, execution: "execution", publisher: "execution", source: "execution", counts: true },
    { pruned: true, execution: "execution", publisher: "execution", source: "execution", counts: true },
    { pruned: false, execution: "execution", publisher: "assigned", source: "assigned", counts: false },
    { pruned: false, execution: "execution", publisher: "execution", source: "other", counts: false },
    { pruned: true, execution: "assigned", publisher: "assigned", source: "assigned", counts: false },
    { pruned: false, execution: "assigned", publisher: "assigned", source: "assigned", counts: false },
  ])("accounts for cumulative-only prices by execution identity ($pruned, $execution, $publisher, $source)", async ({
    pruned, execution, publisher, source, counts,
  }) => {
    vi.useFakeTimers();
    const costStore = new AutomationStore(stateDb, { runHistoryLimit: 1 });
    const service = new DesktopAutomationService({ registry, store: costStore });
    try {
      service.start();
      costStore.createAutomation({
        id: "costs", backend: "codex", threadId: "assigned", name: "Check email",
        taskPrompt: "Check mail", schedule: { kind: "interval", every: 5, unit: "minutes" }, now: 1,
      });
      costStore.createRun({ id: "cost-run", automationId: "costs", trigger: "manual", now: 2 });
      costStore.markRunStarted({
        runId: "cost-run", backendThreadId: execution, backendTurnId: "cost-turn", now: 3,
      });
      costStore.markRunTerminal({ runId: "cost-run", status: "completed", now: Date.now() });
      if (pruned) {
        costStore.createRun({ id: "next", automationId: "costs", trigger: "manual", now: Date.now() + 1 });
        expect(costStore.getRun("cost-run")).toBeUndefined();
      }
      await Promise.all(registryListeners.map((listener) => listener({
        backend: "codex",
        notification: {
          method: "thread/pricing/updated",
          params: {
            threadId: publisher,
            pricing: { summaries: [], lines: [{
              backend: "codex", threadId: source, turnId: "cost-turn", scope: "turn",
              turnUsageAttributed: false, totalCostMicros: 123, totalTokens: 20, currency: "USD",
            }] },
          },
        },
      } as unknown as AgentEvent)));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(costStore.getAutomation("costs")?.lifetimeCost?.totalMicros).toBe(counts ? 123 : undefined);
      if (!pruned) {
        expect(costStore.getRun("cost-run")?.usage?.totalTokens).toBe(counts ? 20 : undefined);
        expect(service.list().automations[0]?.costTodayMicros).toBe(counts ? 123 : undefined);
      }
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it.each([false, true])("bounds turn lookups as unrelated automation history grows (ANALYZE: %s)", async (analyzed) => {
    vi.useFakeTimers();
    const service = new DesktopAutomationService({ registry, store });
    const raw = stateDb.raw;
    const prepare = raw.prepare.bind(raw);
    const plans: string[] = [];
    const turnKeySeek = /SEARCH automation_runs USING .*\((?:backend=\? AND backend_turn_id=\?|backend_turn_id=\? AND backend=\?)\)/;
    const runningStatusSeek = /SEARCH automation_runs USING .*\(status=\?\)/;
    // Measure the SELECTs issued by the real registry subscriber, with their
    // actual parameters, on the native database used by the store.
    const prepareSpy = vi.spyOn(raw, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (/^\s*SELECT\b/i.test(sql) && /\bFROM automation_runs\b/i.test(sql)) {
        const explain = prepare(`EXPLAIN QUERY PLAN ${sql}`);
        const trace = <T>(execute: (...args: unknown[]) => T) => (...args: unknown[]): T => {
          const rows = explain.all(...args) as Array<{ detail: string }>;
          plans.push(rows.map((row) => row.detail).join("\n"));
          return execute(...args);
        };
        statement.get = trace(statement.get.bind(statement));
        statement.all = trace(statement.all.bind(statement));
      }
      return statement;
    });
    const emit = async (event: AgentEvent) => {
      expect(registryListeners).toHaveLength(1);
      await registryListeners[0]!(event);
    };

    try {
      const automation = store.createAutomation({
        id: "lookup-automation",
        backend: "codex",
        threadId: "owner-thread",
        name: "Turn lookup",
        taskPrompt: "Check.",
        schedule: { kind: "interval", every: 5, unit: "minutes" },
        status: "paused",
        now: 0,
      });
      const insertAutomation = prepare(`INSERT INTO automations
        (automation_id, backend, thread_id, name, status, backlog_policy, created_at, updated_at, payload)
        VALUES (?, 'codex', ?, 'History', 'paused', 'coalesce', 0, 0, '{}')`);
      const insertRun = prepare(`INSERT INTO automation_runs
        (run_id, automation_id, backend, thread_id, status, trigger, backend_turn_id, created_at, updated_at, payload)
        VALUES (?, ?, 'codex', ?, 'completed', 'manual', ?, ?, ?, '{}')`);
      const seedHistory = raw.transaction((from: number, to: number) => {
        for (let agent = from; agent < to; agent += 1) {
          const id = `history-agent-${agent}`;
          const thread = `history-thread-${agent}`;
          insertAutomation.run(id, thread);
          for (let index = 0; index < 50; index += 1) {
            const run = `history-run-${agent}-${index}`;
            insertRun.run(run, id, thread, `history-turn-${agent}-${index}`, index, index);
          }
        }
      });
      service.start();
      store.createRun({ id: "lookup-run", automationId: automation.id, trigger: "manual", now: 0 });
      store.markRunStarted({ runId: "lookup-run", backendTurnId: "lookup-turn", now: 1 });

      let previousAgents = 0;
      let cost = 0;
      for (const agents of [20, 40, 1_000]) {
        seedHistory(previousAgents, agents);
        previousAgents = agents;
        if (analyzed) raw.exec("ANALYZE automation_runs");
        const fixture = `${agents * 50} completed runs, analyzed=${analyzed}`;
        plans.length = 0;
        cost += 1;
        await emit({
          backend: "codex",
          notification: {
            method: "thread/pricing/updated",
            params: {
              threadId: "execution-thread",
              pricing: {
                summaries: [],
                lines: [
                  { scope: "turn", turnId: "lookup-turn", totalCostMicros: cost },
                  { scope: "turn", turnId: "manual-turn", totalCostMicros: 99 },
                ],
              },
            },
          },
        } as unknown as AgentEvent);
        expect.soft(plans, fixture).toHaveLength(1);
        expect.soft(plans[0], fixture).toMatch(turnKeySeek);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(store.getRun("lookup-run")?.usage).toEqual({ totalCostMicros: cost });

        plans.length = 0;
        await emit({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "manual-thread",
              turnId: "manual-turn",
              turn: { id: "manual-turn", status: "completed" },
            },
          },
        } as AgentEvent);
        expect.soft(plans.length, fixture).toBeLessThanOrEqual(3);
        expect.soft(plans.at(-1), fixture).toMatch(turnKeySeek);
        for (const plan of plans.slice(0, -1)) {
          expect.soft(turnKeySeek.test(plan) || runningStatusSeek.test(plan), fixture).toBe(true);
        }
        expect(store.getRun("lookup-run")?.status).toBe("running");

        plans.length = 0;
        await emit({
          backend: "codex",
          notification: {
            method: "item/agentMessage/delta",
            params: { threadId: "manual-thread", turnId: "manual-turn", itemId: "manual-item", delta: "Manual" },
          },
        } as AgentEvent);
        expect.soft(plans, fixture).toHaveLength(1);
        const [streamPlan = ""] = plans;
        expect.soft(turnKeySeek.test(streamPlan) || runningStatusSeek.test(streamPlan), fixture).toBe(true);
      }
    } finally {
      prepareSpy.mockRestore();
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("lists an active run as the latest automation status", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: {
        kind: "interval",
        every: 5,
        unit: "minutes",
      },
    });

    const runNow = await service.runNow({ automationId: created.automation.id });

    expect(runNow.run.status).toBe("running");
    expect(service.list({ backend: "codex", threadId: "thread-1" }).automations)
      .toEqual([
        expect.objectContaining({
          id: created.automation.id,
          lastRunAt: runNow.run.startedAt,
          lastRunStatus: "running",
        }),
      ]);
  });

  it("schedules from now when update enables a paused automation", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      enabled: false,
      schedule: {
        kind: "interval",
        every: 5,
        unit: "minutes",
      },
    });

    const updated = await service.update({
      automationId: created.automation.id,
      enabled: true,
    });

    expect(updated.automation.status).toBe("enabled");
    expect(updated.automation.nextRunAt).toBeGreaterThan(Date.now());
  });

  it("reassigns an automation to another Agent thread", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: {
        kind: "interval",
        every: 5,
        unit: "minutes",
      },
    });
    publishedEvents = [];

    const updated = await service.update({
      automationId: created.automation.id,
      backend: "codex",
      threadId: "thread-2",
    });

    expect(updated.automation).toMatchObject({
      backend: "codex",
      threadId: "thread-2",
    });
    expect(registry.getThreadAgentMetadata).toHaveBeenCalledWith({
      backend: "codex",
      threadId: "thread-2",
    });
    expect(service.list({ backend: "codex", threadId: "thread-1" }).automations)
      .toEqual([]);
    expect(service.list({ backend: "codex", threadId: "thread-2" }).automations)
      .toEqual([expect.objectContaining({ id: created.automation.id })]);
    expect(publishedEvents).toEqual(
      expect.arrayContaining([
        {
          backend: "codex",
          notification: {
            method: "thread/automations/updated",
            params: { threadId: "thread-1" },
          },
        },
        {
          backend: "codex",
          notification: {
            method: "thread/automations/updated",
            params: { threadId: "thread-2" },
          },
        },
      ]),
    );
  });

  it("publishes run updates for queue lifecycle events by run id", async () => {
    const service = new DesktopAutomationService({ registry, store });
    service.start();
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: {
        kind: "weekdays",
        timeOfDay: { hour: 9, minute: 0 },
      },
    });
    const runNow = await service.runNow({ automationId: created.automation.id });
    publishedEvents = [];

    await Promise.all(
      registryListeners.map((listener) =>
        listener({
          backend: "codex",
          notification: {
            method: "item/completed",
            params: {
              threadId: "headless-thread-1",
              turnId: "turn-1",
              item: {
                id: "assistant-progress-1",
                text: "Checking the inbox now.",
                type: "agentMessage",
              },
            },
          },
        } as AgentEvent),
      ),
    );
    expect(store.getRunArtifact(runNow.run.id)).toBeUndefined();
    await expect(
      service.getRunArtifact({ runId: runNow.run.id }),
    ).resolves.toMatchObject({
      artifact: {
        runId: runNow.run.id,
        status: "running",
        transcriptEvents: expect.arrayContaining([
          expect.objectContaining({ kind: "invocation" }),
          expect.objectContaining({
            kind: "assistant_final",
            text: "Checking the inbox now.",
          }),
        ]),
      },
    });
    const inspectionHandler = vi.mocked(registry.setAutomationInspectionHandler).mock
      .calls.at(-1)?.[0];
    expect(inspectionHandler).toBeDefined();
    await expect(inspectionHandler!({
      operation: "get_automation_run_artifact",
      context: { backend: "codex", threadId: "thread-1" },
      args: { runId: runNow.run.id },
    })).resolves.toMatchObject({
      ok: true,
      data: {
        artifact: {
          transcriptEvents: expect.arrayContaining([
            expect.objectContaining({
              kind: "assistant_final",
              text: "Checking the inbox now.",
            }),
          ]),
        },
      },
    });
    expect(publishedEvents).toContainEqual({
      backend: "codex",
      notification: {
        method: "automation/run/transcript/updated",
        params: { runId: runNow.run.id },
      },
    });
    // Streaming deltas must not be persisted as transcript events (they showed
    // up as fragment "lifecycle" lines like "]}").
    await Promise.all(
      registryListeners.map((listener) =>
        listener({
          backend: "codex",
          notification: {
            method: "item/agentMessage/delta",
            params: {
              threadId: "headless-thread-1",
              turnId: "turn-1",
              itemId: "assistant-final-1",
              delta: "DELTA_FRAGMENT_]}",
            },
          },
        } as AgentEvent),
      ),
    );
    await Promise.all(
      registryListeners.map((listener) =>
        listener({
          backend: "codex",
          notification: {
            method: "thread/turnQueue/updated",
            params: {
              threadId: "thread-1",
              queueEntryId: runNow.queueEntryId ?? "queue-1",
              origin: "automation",
              status: "terminal",
              automationRunId: runNow.run.id,
              finalText: "Inbox summary is ready.",
              terminalStatus: "turn/completed",
              turnId: "turn-1",
            },
          },
        } as AgentEvent),
      ),
    );

    expect(publishedEvents).toContainEqual({
      backend: "codex",
      notification: {
        method: "automation/run/updated",
        params: expect.objectContaining({
          automationId: created.automation.id,
          runId: runNow.run.id,
          status: "completed",
          threadId: "thread-1",
        }),
      },
    });
    expect(store.getRunArtifact(runNow.run.id)).toMatchObject({
      runId: runNow.run.id,
      automationId: created.automation.id,
      status: "completed",
      finalText: "Inbox summary is ready.",
      transcriptEvents: expect.arrayContaining([
        expect.objectContaining({ kind: "invocation" }),
        expect.objectContaining({
          kind: "assistant_final",
          text: "Checking the inbox now.",
        }),
        expect.objectContaining({
          kind: "assistant_final",
          text: "Inbox summary is ready.",
        }),
        expect.objectContaining({ kind: "lifecycle" }),
      ]),
    });
    expect(
      store
        .getRunArtifact(runNow.run.id)
        ?.transcriptEvents.some((entry) =>
          entry.text?.includes("DELTA_FRAGMENT"),
        ),
    ).toBe(false);
    await expect(service.getRunArtifact({ runId: runNow.run.id })).resolves.toMatchObject({
      artifact: {
        runId: runNow.run.id,
        finalText: "Inbox summary is ready.",
        outputDecision: {
          kind: "parse_failed",
          summary: "Inbox summary is ready.",
        },
      },
      rollout: {
        threadId: "headless-thread-1",
        turnId: "turn-1",
      },
    });
    expect(registry.readThread).not.toHaveBeenCalled();
  });

  it("keeps quiet structured scheduled results out of timeline cards", async () => {
    const service = new DesktopAutomationService({ registry, store });
    service.start();
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: {
        kind: "weekdays",
        timeOfDay: { hour: 9, minute: 0 },
      },
    });
    const run = store.createRun({
      id: "run-quiet",
      automationId: created.automation.id,
      trigger: "scheduled",
      scheduledFor: 1_000,
      now: 1_000,
    });
    expect(run).toBeDefined();
    store.markRunStarted({
      runId: "run-quiet",
      backendTurnId: "turn-quiet",
      startedAt: 1_100,
      now: 1_100,
    });

    await Promise.all(
      registryListeners.map((listener) =>
        listener({
          backend: "codex",
          notification: {
            method: "thread/turnQueue/updated",
            params: {
              threadId: "thread-1",
              queueEntryId: "headless:run-quiet",
              origin: "automation",
              status: "terminal",
              automationRunId: "run-quiet",
              terminalStatus: "turn/completed",
              turnId: "turn-quiet",
              finalText: JSON.stringify({
                decision: "quiet",
                summary: "No important mail.",
              }),
            },
          },
        } as AgentEvent),
      ),
    );

    await expect(service.getRunArtifact({ runId: "run-quiet" })).resolves.toMatchObject({
      artifact: {
        outputDecision: {
          kind: "quiet",
          summary: "No important mail.",
        },
      },
    });
  });

  it("recovers automation completion from the backend terminal event when the headless queue event is missed", async () => {
    const service = new DesktopAutomationService({ registry, store });
    service.start();
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check weather",
      taskPrompt: "Check weather",
      schedule: {
        kind: "interval",
        every: 5,
        unit: "minutes",
      },
    });
    const run = store.createRun({
      id: "run-weather",
      automationId: created.automation.id,
      trigger: "scheduled",
      scheduledFor: 1_000,
      now: 1_000,
    });
    expect(run).toBeDefined();
    store.markRunStarted({
      runId: "run-weather",
      backendTurnId: "turn-weather",
      startedAt: 1_100,
      now: 1_100,
    });
    const queuedRun = store.createRun({
      id: "run-weather-queued",
      automationId: created.automation.id,
      trigger: "scheduled",
      scheduledFor: 2_000,
      now: 2_000,
    });
    expect(queuedRun).toBeDefined();
    store.markRunQueued({
      runId: "run-weather-queued",
      queueEntryId: "automation-lane:run-weather-queued",
      queuedAt: 2_100,
      now: 2_100,
    });
    publishedEvents = [];

    await Promise.all(
      registryListeners.map((listener) =>
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "headless-thread-1",
              turnId: "turn-weather",
              turn: {
                id: "turn-weather",
                status: "completed",
                output: [{ type: "text", text: "No rain is expected soon." }],
              },
            },
          },
        } as AgentEvent),
      ),
    );

    expect(store.getRun("run-weather")).toMatchObject({
      status: "completed",
      backendTurnId: "turn-weather",
    });
    expect(store.getRun("run-weather-queued")).toMatchObject({
      backendThreadId: "headless-thread-1",
      status: "running",
      backendTurnId: "turn-1",
    });
    expect(registry.startAutomationHeadlessTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        automationName: "Check weather",
        automationRunId: "run-weather-queued",
      }),
    );
    expect(store.getRunArtifact("run-weather")).toMatchObject({
      finalText: "No rain is expected soon.",
      outputDecision: {
        kind: "parse_failed",
        summary: "No rain is expected soon.",
      },
    });
    expect(publishedEvents).toContainEqual({
      backend: "codex",
      notification: {
        method: "automation/run/updated",
        params: expect.objectContaining({
          automationId: created.automation.id,
          runId: "run-weather",
          status: "completed",
          threadId: "thread-1",
        }),
      },
    });
  });

  it("keeps only a terminal turn's last message as the run's final text", async () => {
    const service = new DesktopAutomationService({ registry, store });
    service.start();
    const created = await service.create({
      backend: "claude",
      threadId: "thread-1",
      name: "Check weather",
      taskPrompt: "Check weather",
      schedule: {
        kind: "interval",
        every: 5,
        unit: "minutes",
      },
    });
    store.createRun({
      id: "run-weather",
      automationId: created.automation.id,
      trigger: "scheduled",
      scheduledFor: 1_000,
      now: 1_000,
    });
    store.markRunStarted({
      runId: "run-weather",
      backendTurnId: "turn-weather",
      startedAt: 1_100,
      now: 1_100,
    });

    // Claude reports every assistant message of the turn as its own part.
    await Promise.all(
      registryListeners.map((listener) =>
        listener({
          backend: "claude",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "headless-thread-1",
              turnId: "turn-weather",
              turn: {
                id: "turn-weather",
                status: "completed",
                output: [
                  { type: "text", text: "Now checking the forecast." },
                  { type: "text", text: "No rain is expected soon." },
                  { type: "text", text: "" },
                ],
              },
            },
          },
        } as AgentEvent),
      ),
    );

    expect(store.getRunArtifact("run-weather")).toMatchObject({
      finalText: "No rain is expected soon.",
      outputDecision: {
        kind: "parse_failed",
        summary: "No rain is expected soon.",
      },
    });
  });

  it("quietly ignores terminal backend turns that are not automations", async () => {
    const service = new DesktopAutomationService({ registry, store });
    service.start();
    automationLoggerMock.debug.mockClear();
    automationLoggerMock.warn.mockClear();

    await Promise.all(
      registryListeners.map((listener) =>
        listener({
          backend: "codex",
          notification: {
            method: "turn/completed",
            params: {
              threadId: "ordinary-thread",
              turnId: "ordinary-turn",
              turn: {
                id: "ordinary-turn",
                status: "completed",
              },
            },
          },
        } as AgentEvent),
      ),
    );

    expect(automationLoggerMock.warn).not.toHaveBeenCalled();
    expect(automationLoggerMock.debug).toHaveBeenCalledWith(
      "terminal backend turn was not an automation",
      {
        backend: "codex",
        method: "turn/completed",
        threadId: "ordinary-thread",
        turnId: "ordinary-turn",
      },
    );
  });

  it("recovers automation completion from a structured assistant final when terminal correlation is missed", async () => {
    const service = new DesktopAutomationService({ registry, store });
    service.start();
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check weather",
      taskPrompt: "Check weather",
      schedule: {
        kind: "interval",
        every: 5,
        unit: "minutes",
      },
    });
    const run = store.createRun({
      id: "run-weather",
      automationId: created.automation.id,
      trigger: "manual",
      now: 1_000,
    });
    expect(run).toBeDefined();
    store.markRunStarted({
      runId: "run-weather",
      backendThreadId: "headless-thread-1",
      backendTurnId: "turn-weather",
      startedAt: 1_100,
      now: 1_100,
    });
    publishedEvents = [];

    await Promise.all(
      registryListeners.map((listener) =>
        listener({
          backend: "codex",
          notification: {
            method: "item/completed",
            params: {
              threadId: "headless-thread-1",
              turnId: "turn-weather",
              item: {
                id: "assistant-final",
                text: JSON.stringify({
                  decision: "post_card",
                  summary: "Rain is expected today.",
                  details: "Forecast confidence is high this afternoon.",
                }),
                type: "agentMessage",
              },
            },
          },
        } as AgentEvent),
      ),
    );

    expect(store.getRun("run-weather")).toMatchObject({
      status: "completed",
      backendTurnId: "turn-weather",
    });
    expect(store.getRunArtifact("run-weather")).toMatchObject({
      finalText: expect.stringContaining("Rain is expected today."),
      outputDecision: {
        kind: "post_card",
        summary: "Rain is expected today.",
        details: "Forecast confidence is high this afternoon.",
      },
    });
    expect(publishedEvents).toContainEqual({
      backend: "codex",
      notification: {
        method: "automation/run/updated",
        params: expect.objectContaining({
          automationId: created.automation.id,
          runId: "run-weather",
          status: "completed",
          threadId: "thread-1",
        }),
      },
    });
  });

  it("registers automation inspection for Agent tool access", async () => {
    const service = new DesktopAutomationService({ registry, store });
    service.start();
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check weather",
      taskPrompt: "Check weather",
      schedule: {
        kind: "interval",
        every: 5,
        unit: "minutes",
      },
    });
    const run = store.createRun({
      id: "run-context",
      automationId: created.automation.id,
      trigger: "scheduled",
      scheduledFor: 1_000,
      now: 1_000,
    });
    expect(run).toBeDefined();
    store.markRunTerminal({
      runId: "run-context",
      status: "completed",
      completedAt: 2_000,
      now: 2_000,
    });
    store.upsertRunArtifact({
      runId: "run-context",
      status: "completed",
      outputDecision: {
        kind: "post_card",
        summary: "Rain is already underway.",
        details: "Hourly forecast shows rain through at least 5 AM.",
      },
    });

    const handler = vi.mocked(registry.setAutomationInspectionHandler).mock
      .calls.at(-1)?.[0];
    expect(handler).toBeDefined();
    const response = await handler!({
      operation: "summarize_automation_status",
      context: {
        backend: "codex",
        threadId: "thread-1",
      },
      args: {},
    });
    expect(response).toMatchObject({
      ok: true,
      data: {
        recentRuns: [
          expect.objectContaining({
            outputSummary: "Rain is already underway.",
          }),
        ],
      },
    });
  });

  it("denies automation inspection for ordinary work threads", async () => {
    const service = new DesktopAutomationService({ registry, store });
    service.start();
    const handler = vi.mocked(registry.setAutomationInspectionHandler).mock
      .calls.at(-1)?.[0];
    expect(handler).toBeDefined();

    registry.getThreadAgentMetadata = vi.fn(async () => undefined);

    await expect(
      handler!({
        operation: "list_automations",
        context: {
          backend: "codex",
          threadId: "thread-1",
        },
        args: {},
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: {
        code: "forbidden",
        message: "Automation inspection is only available to Agent threads.",
      },
    });
  });

  it("cannot rearm workflow schedules after shutdown has started", () => {
    const service = new DesktopAutomationService({ registry, store });
    const next = vi.fn(() => undefined);
    const schedules = { next, evaluate: async () => {} };
    try {
      service.start();
      service.setWorkflowSchedules(schedules);
      expect(next).toHaveBeenCalled();
      expect(service.workflowEventsEnabled()).toBe(true);
      service.prepareForShutdown();
      expect(service.workflowEventsEnabled()).toBe(false);
      next.mockClear();
      service.setWorkflowSchedules(schedules);
      expect(next).not.toHaveBeenCalled();
    } finally {
      service.dispose();
    }
  });

  it("keeps automation state inspectable but blocks runs when automations are disabled", async () => {
    const service = new DesktopAutomationService({
      registry,
      runtime: {
        disabled: true,
        disabledReason: "PWRAGENT_DISABLE_AUTOMATIONS is enabled",
      },
      store,
    });
    service.start();
    expect(service.workflowEventsEnabled()).toBe(false);

    expect(registry.onEvent).not.toHaveBeenCalled();

    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check weather",
      taskPrompt: "Check weather",
      schedule: {
        kind: "interval",
        every: 5,
        unit: "minutes",
      },
    });

    expect(service.list({ backend: "codex", threadId: "thread-1" }).automations)
      .toEqual([expect.objectContaining({ id: created.automation.id })]);
    await expect(
      service.runNow({ automationId: created.automation.id }),
    ).rejects.toThrow(
      "Automations are disabled for this app instance: PWRAGENT_DISABLE_AUTOMATIONS is enabled",
    );
    expect(registry.submitTurn).not.toHaveBeenCalled();
    expect(registry.startAutomationHeadlessTurn).not.toHaveBeenCalled();
  });

  it("cancels every queued automation turn when deleting an automation", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: {
        kind: "weekdays",
        timeOfDay: { hour: 9, minute: 0 },
      },
    });

    for (let index = 1; index <= 55; index += 1) {
      const run = store.createRun({
        id: `run-${index}`,
        automationId: created.automation.id,
        trigger: "manual",
        now: 1_000 + index,
      });
      expect(run).toBeDefined();
      store.markRunQueued({
        runId: `run-${index}`,
        queueEntryId: `queue-${index}`,
        queuedAt: 2_000 + index,
        now: 2_000 + index,
      });
    }

    await service.delete({ automationId: created.automation.id });

    expect(registry.cancelQueuedTurn).toHaveBeenCalledTimes(55);
    expect(
      (registry.cancelQueuedTurn as ReturnType<typeof vi.fn>).mock.calls.map(
        ([entryId]) => entryId,
      ),
    ).toEqual(Array.from({ length: 55 }, (_, index) => `queue-${55 - index}`));
  });

  it("cancels queued automation turns when pausing an automation", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: {
        kind: "weekdays",
        timeOfDay: { hour: 9, minute: 0 },
      },
    });
    const run = store.createRun({
      id: "run-1",
      automationId: created.automation.id,
      trigger: "scheduled",
      scheduledFor: 10_000,
      now: 10_000,
    });
    expect(run).toBeDefined();
    store.markRunQueued({
      runId: "run-1",
      queueEntryId: "queue-1",
      queuedAt: 10_100,
      now: 10_100,
    });

    await service.pause({ automationId: created.automation.id });

    expect(registry.cancelQueuedTurn).toHaveBeenCalledWith(
      "queue-1",
      "Automation paused before this run started.",
    );
    expect(store.listRunsForAutomation(created.automation.id)).toEqual([
      expect.objectContaining({
        id: "run-1",
        status: "cancelled",
        errorMessage: "Automation paused before this run started.",
      }),
    ]);
    expect(publishedEvents).toContainEqual({
      backend: "codex",
      notification: {
        method: "automation/run/updated",
        params: expect.objectContaining({
          automationId: created.automation.id,
          runId: "run-1",
          status: "cancelled",
          threadId: "thread-1",
        }),
      },
    });
  });

  it("cancels queued automation turns when disabling from an update", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Check email",
      taskPrompt: "Check mail",
      schedule: {
        kind: "weekdays",
        timeOfDay: { hour: 9, minute: 0 },
      },
    });
    const run = store.createRun({
      id: "run-1",
      automationId: created.automation.id,
      trigger: "scheduled",
      scheduledFor: 10_000,
      now: 10_000,
    });
    expect(run).toBeDefined();
    store.markRunQueued({
      runId: "run-1",
      queueEntryId: "queue-1",
      queuedAt: 10_100,
      now: 10_100,
    });

    await service.update({
      automationId: created.automation.id,
      enabled: false,
    });

    expect(registry.cancelQueuedTurn).toHaveBeenCalledWith(
      "queue-1",
      "Automation paused before this run started.",
    );
    expect(store.listRunsForAutomation(created.automation.id)).toEqual([
      expect.objectContaining({
        id: "run-1",
        status: "cancelled",
        errorMessage: "Automation paused before this run started.",
      }),
    ]);
    expect(publishedEvents).toContainEqual({
      backend: "codex",
      notification: {
        method: "automation/run/updated",
        params: expect.objectContaining({
          automationId: created.automation.id,
          runId: "run-1",
          status: "cancelled",
          threadId: "thread-1",
        }),
      },
    });
  });
});

describe("DesktopAutomationService.listReplayCandidates", () => {
  const deps = {
    fetchRecent: vi.fn(async () => []),
    supportsHistory: vi.fn((provider: string) => provider === "slack"),
  };

  // The file's own afterEach only closes the database, so these carry calls
  // between cases and the "never fetched" assertion below would depend on
  // which test ran first.
  beforeEach(() => {
    deps.fetchRecent.mockClear();
    deps.supportsHistory.mockClear();
  });

  const createInbound = async (
    service: DesktopAutomationService,
    conversation: Record<string, unknown>,
  ): Promise<string> => {
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "DM triage",
      taskPrompt: "Summarize.",
      triggers: [
        {
          id: "inbound",
          kind: "inbound_message",
          conversation,
          textFilter: { mode: "contains", text: "deploy" },
        },
      ],
    } as never);
    return created.automation.id;
  };

  /**
   * The three refusals are distinct, and the UI shows a different sentence for
   * each. A contact DM on Slack is refused by the scope, not by the provider —
   * reporting that as "provider" points the operator at the working half.
   */
  it("reports a contact DM as a scope refusal, not a provider one", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const automationId = await createInbound(service, {
      channel: "slack",
      conversationId: "U_AVERY",
      conversationKind: "dm",
      recipientUserId: "U_AVERY",
    });

    expect(await service.listReplayCandidates({ automationId }, deps)).toEqual({
      sources: [
        expect.objectContaining({
          candidates: [],
          supported: false,
          unsupportedReason: "contact_dm",
        }),
      ],
      supported: false,
      unsupportedReason: "contact_dm",
    });
    expect(deps.fetchRecent).not.toHaveBeenCalled();
  });

  it("blames the provider, not the scope, where the provider has no history", async () => {
    // "can't read back a contact's direct messages, only a conversation's"
    // would imply a Telegram channel trigger could replay. It cannot.
    const service = new DesktopAutomationService({ registry, store });
    const automationId = await createInbound(service, {
      channel: "telegram",
      conversationId: "4242",
      conversationKind: "dm",
      recipientUserId: "4242",
    });

    expect(await service.listReplayCandidates({ automationId }, deps)).toEqual({
      sources: [
        expect.objectContaining({
          candidates: [],
          supported: false,
          unsupportedReason: "provider",
        }),
      ],
      supported: false,
      unsupportedReason: "provider",
    });
  });

  it("reports a thread or topic scope separately", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const automationId = await createInbound(service, {
      channel: "slack",
      conversationId: "1712345678.000100",
      conversationKind: "thread",
      parentId: "C_ORCHARD",
    });

    expect(await service.listReplayCandidates({ automationId }, deps)).toEqual({
      sources: [
        expect.objectContaining({
          candidates: [],
          supported: false,
          unsupportedReason: "scoped_thread",
        }),
      ],
      supported: false,
      unsupportedReason: "scoped_thread",
    });
  });

  it("reports a provider with no history reader as such", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const automationId = await createInbound(service, {
      channel: "telegram",
      conversationId: "-100",
      conversationKind: "channel",
    });

    expect(await service.listReplayCandidates({ automationId }, deps)).toEqual({
      sources: [
        expect.objectContaining({
          candidates: [],
          supported: false,
          unsupportedReason: "provider",
        }),
      ],
      supported: false,
      unsupportedReason: "provider",
    });
  });

  it("still serves a Slack channel, which none of the three refuse", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const automationId = await createInbound(service, {
      channel: "slack",
      conversationId: "C_ORCHARD",
      conversationKind: "channel",
    });

    expect(await service.listReplayCandidates({ automationId }, deps)).toEqual({
      sources: [expect.objectContaining({ candidates: [], supported: true })],
      supported: true,
    });
  });
});

describe("multi-source inbound automations", () => {
  /**
   * Two Slack channels with DIFFERENT filters, so a test can tell which
   * trigger judged a message, plus a Telegram group, whose provider serves no
   * history in these tests.
   */
  async function createMultiSourceAutomation(service: DesktopAutomationService) {
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Alerts and metrics",
      taskPrompt: "Investigate.",
      triggers: [
        {
          id: "inbound-message",
          kind: "inbound_message",
          name: "text contains \"ERROR\"",
          conversation: {
            channel: "slack",
            conversationId: "C-ALERTS",
            conversationKind: "channel",
            title: "f-alerts",
          },
          conditionGroup: {
            join: "all",
            conditions: [
              { id: "c1", field: "message_text", operator: "contains", values: ["ERROR"] },
            ],
          },
        },
        {
          id: "inbound-message:slack::C-METRICS",
          kind: "inbound_message",
          name: "text contains \"p99\"",
          conversation: {
            channel: "slack",
            conversationId: "C-METRICS",
            conversationKind: "channel",
            title: "f-metrics",
          },
          conditionGroup: {
            join: "all",
            conditions: [
              { id: "c1", field: "message_text", operator: "contains", values: ["p99"] },
            ],
          },
        },
        {
          id: "inbound-message:telegram::-100",
          kind: "inbound_message",
          conversation: {
            channel: "telegram",
            conversationId: "-100",
            conversationKind: "channel",
            title: "Ops Room",
          },
          conditionGroup: { join: "all", conditions: [] },
        },
      ],
      outputActions: [{ id: "agent-context", kind: "agent_context" }],
    });
    return created.automation;
  }

  function previewMessage(conversationId: string, id: string, text: string) {
    return {
      id,
      provider: "slack" as const,
      conversationId,
      receivedAt: 5_000,
      origin: "history" as const,
      actor: { platformUserId: "U1", displayName: "Datadog" },
      text,
    };
  }

  it("starts a run from a message in any watched conversation, as that conversation's trigger", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const automation = await createMultiSourceAutomation(service);

    await expect(
      service.handleMessagingInboundEvent({
        id: "slack-text:metrics",
        kind: "text",
        actor: { platformUserId: "U1", displayName: "Datadog" },
        channel: {
          channel: "slack",
          conversation: { id: "C-METRICS", kind: "channel", title: "f-metrics" },
        },
        receivedAt: 2_000,
        routingState: { opaque: { channelId: "C-METRICS", ts: "1712023032.000001" } },
        text: "p99 latency over budget",
      }),
    ).resolves.toBe(true);

    const [run] = store.listRunsForAutomation(automation.id);
    expect(run?.source).toMatchObject({
      matchedTriggerId: "inbound-message:slack::C-METRICS",
      conversation: { conversationId: "C-METRICS", title: "f-metrics" },
    });
  });

  it("lists replay candidates from every source, each judged by its own trigger", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const automation = await createMultiSourceAutomation(service);
    const fetchRecent = vi.fn(async (params: { conversationId: string }) =>
      params.conversationId === "C-ALERTS"
        ? [previewMessage("C-ALERTS", "a1", "ERROR disk full")]
        : [previewMessage("C-METRICS", "m1", "p99 over budget")],
    );

    const response = await service.listReplayCandidates(
      { automationId: automation.id },
      {
        fetchRecent,
        supportsHistory: (provider) => provider === "slack",
      },
    );

    // The two readable sources split the page; the provider with no history
    // is never asked and does not shrink their share.
    expect(fetchRecent).toHaveBeenCalledTimes(2);
    expect(fetchRecent).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "C-ALERTS", limit: 8 }),
    );
    expect(fetchRecent).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: "C-METRICS", limit: 8 }),
    );
    expect(response.supported).toBe(true);
    expect(
      response.sources.map((source) => [
        source.triggerId,
        source.supported,
        source.unsupportedReason,
      ]),
    ).toEqual([
      ["inbound-message", true, undefined],
      ["inbound-message:slack::C-METRICS", true, undefined],
      ["inbound-message:telegram::-100", false, "provider"],
    ]);
    // Something is readable, so there is no automation-wide refusal to name.
    expect(response.unsupportedReason).toBeUndefined();
    // Each message matches only its own source's filter ("ERROR" vs "p99"),
    // so both reading as matches proves neither was judged by the other
    // source's trigger.
    expect(response.sources[0]?.candidates).toEqual([
      expect.objectContaining({ matches: true, message: expect.objectContaining({ id: "a1" }) }),
    ]);
    expect(response.sources[1]?.candidates).toEqual([
      expect.objectContaining({ matches: true, message: expect.objectContaining({ id: "m1" }) }),
    ]);
    expect(response.sources[2]?.candidates).toEqual([]);
  });

  it("keeps the other sources when one source's history fetch fails", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const automation = await createMultiSourceAutomation(service);

    const response = await service.listReplayCandidates(
      { automationId: automation.id },
      {
        fetchRecent: async (params) => {
          if (params.conversationId === "C-ALERTS") throw new Error("rate limited");
          return [previewMessage("C-METRICS", "m1", "p99 high")];
        },
        supportsHistory: (provider) => provider === "slack",
      },
    );

    expect(response.sources[0]?.candidates).toEqual([]);
    expect(response.sources[1]?.candidates).toHaveLength(1);
  });

  it("reports history as unsupported only when no source's provider serves it", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const automation = await createMultiSourceAutomation(service);

    const response = await service.listReplayCandidates(
      { automationId: automation.id },
      { fetchRecent: vi.fn(async () => []), supportsHistory: () => false },
    );

    expect(response.supported).toBe(false);
    expect(response.unsupportedReason).toBe("provider");
    expect(response.sources).toHaveLength(3);
  });

  it("names no automation-wide reason when every source is refused differently", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Nothing replayable",
      taskPrompt: "Investigate.",
      triggers: [
        {
          id: "contact",
          kind: "inbound_message",
          conversation: {
            channel: "slack",
            conversationId: "U1",
            conversationKind: "dm",
            recipientUserId: "U1",
          },
        },
        {
          id: "telegram-group",
          kind: "inbound_message",
          conversation: {
            channel: "telegram",
            conversationId: "-100",
            conversationKind: "channel",
          },
        },
      ],
      outputActions: [{ id: "agent-context", kind: "agent_context" }],
    });

    const response = await service.listReplayCandidates(
      { automationId: created.automation.id },
      { fetchRecent: vi.fn(async () => []), supportsHistory: (p) => p === "slack" },
    );

    // One sentence would blame one of them for both; each source says its own.
    expect(response.supported).toBe(false);
    expect(response.unsupportedReason).toBeUndefined();
    expect(response.sources.map((source) => source.unsupportedReason)).toEqual([
      "contact_dm",
      "provider",
    ]);
  });

  it("replays a candidate as the trigger that owns its conversation", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const automation = await createMultiSourceAutomation(service);

    await service.replayInbound({
      automationId: automation.id,
      message: previewMessage("C-METRICS", "m1", "p99 high"),
    });

    const [run] = store.listRunsForAutomation(automation.id, 1);
    // Not the first inbound trigger: the message came from f-metrics.
    expect(run?.source).toMatchObject({
      matchedTriggerId: "inbound-message:slack::C-METRICS",
      matchedTriggerName: "text contains \"p99\"",
      conversation: { conversationId: "C-METRICS", title: "f-metrics" },
    });
  });

  it("replays \"anyway\" as the trigger the candidate was listed under", async () => {
    // A Slack DM saved as a channel: history lists its messages (as "no
    // match"), but the matcher's conversation rule rejects a DM for a
    // channel trigger, so ownership can only come from the listing.
    const service = new DesktopAutomationService({ registry, store });
    const created = await service.create({
      backend: "codex",
      threadId: "thread-1",
      name: "Mislabeled DM",
      taskPrompt: "Investigate.",
      triggers: [
        {
          id: "dm-as-channel",
          kind: "inbound_message",
          conversation: {
            channel: "slack",
            conversationId: "D123",
            conversationKind: "channel",
          },
        },
      ],
      outputActions: [{ id: "agent-context", kind: "agent_context" }],
    });
    const message = {
      ...previewMessage("D123", "d1", "ERROR"),
      conversationKind: "dm" as const,
    };

    await expect(
      service.replayInbound({ automationId: created.automation.id, message }),
    ).rejects.toThrow(/not from a conversation this automation watches/);
    await service.replayInbound({
      automationId: created.automation.id,
      message,
      triggerId: "dm-as-channel",
    });

    const [run] = store.listRunsForAutomation(created.automation.id, 1);
    expect(run?.source?.matchedTriggerId).toBe("dm-as-channel");
  });

  it("refuses a trigger id the automation no longer has", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const automation = await createMultiSourceAutomation(service);

    await expect(
      service.replayInbound({
        automationId: automation.id,
        message: previewMessage("C-METRICS", "m1", "p99 high"),
        triggerId: "removed-since-listing",
      }),
    ).rejects.toThrow(/no longer watches that conversation/);
    expect(store.listRunsForAutomation(automation.id)).toEqual([]);
  });

  it("refuses to replay a message from a conversation the automation does not watch", async () => {
    const service = new DesktopAutomationService({ registry, store });
    const automation = await createMultiSourceAutomation(service);

    await expect(
      service.replayInbound({
        automationId: automation.id,
        message: previewMessage("C-ELSEWHERE", "x1", "ERROR"),
      }),
    ).rejects.toThrow(/not from a conversation this automation watches/);
    expect(store.listRunsForAutomation(automation.id)).toEqual([]);
  });

  describe("two Telegram bots in one group", () => {
    const NAMED = `mc_${"c".repeat(32)}`;
    // The same group and the same people, reached through two bots.
    const group = (connectionId?: string) => ({
      channel: "telegram" as const,
      ...(connectionId === undefined ? {} : { connectionId }),
      conversationId: "-1001234567890",
      conversationKind: "channel" as const,
      title: "Orchard Ops",
    });
    const telegramMessage = (id: string, actorId: string, name: string, connectionId?: string) => ({
      id,
      provider: "telegram" as const,
      ...(connectionId === undefined ? {} : { connectionId }),
      conversationId: "-1001234567890",
      conversationKind: "channel" as const,
      receivedAt: 5_000,
      actor: { platformUserId: actorId, displayName: name },
      text: "deploy failed",
    });

    async function createTwoBotAutomation(service: DesktopAutomationService) {
      const created = await service.create({
        backend: "codex",
        threadId: "thread-1",
        name: "Orchard on two bots",
        taskPrompt: "Investigate.",
        triggers: [
          { id: "original", kind: "inbound_message", conversation: group() },
          { id: "named", kind: "inbound_message", conversation: group(NAMED) },
        ],
        outputActions: [{ id: "agent-context", kind: "agent_context" }],
      });
      return created.automation;
    }

    it("replays through the listed trigger's bot when the message carries none", async () => {
      const service = new DesktopAutomationService({ registry, store });
      const automation = await createTwoBotAutomation(service);

      await service.replayInbound({
        automationId: automation.id,
        message: telegramMessage("t1", "42", "Dana"),
        triggerId: "named",
      });

      const [run] = store.listRunsForAutomation(automation.id, 1);
      expect(run?.source?.matchedTriggerId).toBe("named");
      expect(run?.source?.conversation.connectionId).toBe(NAMED);
    });

    it("resolves an unlisted message by its own bot, never the other one", async () => {
      const service = new DesktopAutomationService({ registry, store });
      const automation = await createTwoBotAutomation(service);

      await service.replayInbound({
        automationId: automation.id,
        message: telegramMessage("t2", "42", "Dana", NAMED),
      });
      await service.replayInbound({
        automationId: automation.id,
        message: telegramMessage("t3", "42", "Dana"),
      });

      const runs = store.listRunsForAutomation(automation.id);
      expect(runs.map((run) => [run.source?.eventId, run.source?.matchedTriggerId, run.source?.conversation.connectionId]))
        .toEqual(expect.arrayContaining([["t2", "named", NAMED], ["t3", "original", undefined]]));
    });

    it("refuses a message another bot delivered", async () => {
      const service = new DesktopAutomationService({ registry, store });
      const automation = await createTwoBotAutomation(service);

      await expect(service.replayInbound({
        automationId: automation.id,
        message: telegramMessage("t4", "42", "Dana", NAMED),
        triggerId: "original",
      })).rejects.toThrow(/different bot/);
      expect(store.listRunsForAutomation(automation.id)).toEqual([]);
    });

    it("never reads a named bot's history through the original adapter", async () => {
      const service = new DesktopAutomationService({ registry, store });
      const automation = await createTwoBotAutomation(service);
      const fetchRecent = vi.fn(async () => []);

      const response = await service.listReplayCandidates(
        { automationId: automation.id },
        { fetchRecent, supportsHistory: () => true },
      );

      expect(response.sources.map((source) => [source.triggerId, source.unsupportedReason]))
        .toEqual([["original", undefined], ["named", "provider"]]);
      expect(fetchRecent).toHaveBeenCalledTimes(1);
    });

    it("suggests each bot's own past senders and skips the original directory for a named bot", async () => {
      const service = new DesktopAutomationService({ registry, store });
      const automation = await createTwoBotAutomation(service);
      await service.replayInbound({
        automationId: automation.id,
        message: telegramMessage("t5", "42", "Dana on Orchard bot"),
        triggerId: "named",
      });
      await service.replayInbound({
        automationId: automation.id,
        message: telegramMessage("t6", "77", "Avery on original bot"),
        triggerId: "original",
      });
      const searchDirectory = vi.fn(async () => ({ actors: [], supported: true }));

      const named = await service.searchSenders(
        { provider: "telegram", connectionId: NAMED, automationId: automation.id, query: "" },
        { searchDirectory },
      );
      expect(named.suggestions.map((suggestion) => suggestion.platformUserId)).toEqual(["42"]);
      expect(named.directorySupported).toBe(false);
      expect(searchDirectory).not.toHaveBeenCalled();

      const original = await service.searchSenders(
        { provider: "telegram", automationId: automation.id, query: "" },
        { searchDirectory },
      );
      expect(original.suggestions.map((suggestion) => suggestion.platformUserId)).toEqual(["77"]);
      expect(searchDirectory).toHaveBeenCalledTimes(1);
    });
  });

  it("splits the replay page across sources without going below the per-source floor", () => {
    expect(replayCandidateLimitPerSource(1)).toBe(15);
    expect(replayCandidateLimitPerSource(2)).toBe(8);
    expect(replayCandidateLimitPerSource(3)).toBe(5);
    expect(replayCandidateLimitPerSource(10)).toBe(5);
  });
});

describe("DesktopAutomationService startup reconcile (PWR-201)", () => {
  const deadOwner = { instanceId: "runtime-v2-previous", processId: 4_242, startedAt: 1 };

  function seedPreviousProcessRuns(): void {
    const previous = new AutomationStore(stateDb, { runOwner: deadOwner });
    for (const [index, name] of ["Morning digest", "Inbox triage"].entries()) {
      previous.createAutomation({
        id: `automation-${index}`,
        backend: "codex",
        threadId: `agent-thread-${index}`,
        name,
        taskPrompt: "Summarize",
        schedule: { kind: "interval", every: 5, unit: "minutes" },
        // Ahead of now and inside the interval: nothing to reschedule.
        nextRunAt: Date.now() + 60_000,
        now: 1_000,
      });
    }
    previous.createRun({ id: "run-running", automationId: "automation-0", trigger: "manual", now: 2_000 });
    previous.markRunStarted({ runId: "run-running", backendTurnId: "turn-1", now: 2_100 });
    previous.createRun({ id: "run-queued", automationId: "automation-1", trigger: "manual", now: 2_000 });
    previous.markRunQueued({ runId: "run-queued", queueEntryId: "queue-9", now: 2_050 });
    previous.createRun({ id: "run-done", automationId: "automation-1", trigger: "manual", now: 1_500 });
    previous.markRunTerminal({ runId: "run-done", status: "completed", now: 1_600 });
  }

  function runUpdates(): AgentEvent[] {
    return publishedEvents.filter((event) => event.notification.method === "automation/run/updated");
  }

  it.each([1, 3])("keeps adopted work queued through %i provider ownership retries", async (denials) => {
    vi.useFakeTimers();
    const now = Date.now();
    seedPreviousProcessRuns();
    const previous = new AutomationStore(stateDb, { runOwner: deadOwner });
    previous.createRun({
      id: "recovery-lease", automationId: "automation-0", trigger: "manual", recoverOnRestart: true, now,
    });
    const current = new AutomationStore(stateDb, {
      runOwner: { instanceId: "current", processId: 4_243, startedAt: now },
    });
    let admitted = false;
    Object.assign(registry, { tryAdmitAutomationProvider: () => admitted });
    const service = new DesktopAutomationService({
      registry, store: current, runOwnerLiveness: () => "dead",
    });
    try {
      service.start();
      for (let check = 0; check < denials; check += 1) {
        await vi.advanceTimersByTimeAsync(RUNTIME_LEASE_RETRY_MS);
        expect(current.getRun("recovery-lease")).toMatchObject({ status: "queued", resumedAt: now });
        expect(registry.startAutomationHeadlessTurn).not.toHaveBeenCalled();
      }
      admitted = true;
      await vi.advanceTimersByTimeAsync(RUNTIME_LEASE_RETRY_MS);
      expect(current.getRun("recovery-lease")).toMatchObject({ status: "running", resumedAt: now });
      expect(registry.startAutomationHeadlessTurn).toHaveBeenCalledOnce();
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it.each([1_000, 2_000])("preserves deferred startup recovery through a sweep at +%i ms", async (dueIn) => {
    vi.useFakeTimers();
    const now = Date.now();
    seedPreviousProcessRuns();
    const previous = new AutomationStore(stateDb, { runOwner: deadOwner });
    previous.createRun({
      id: "recovery-unconfirmed", automationId: "automation-0", trigger: "manual", recoverOnRestart: true, now,
    });
    previous.updateAutomation("automation-1", { nextRunAt: now + dueIn, now });
    const current = new AutomationStore(stateDb, {
      runOwner: { instanceId: "current", processId: 4_243, startedAt: now },
    });
    let previousState: "unconfirmed" | "dead" = "unconfirmed";
    const service = new DesktopAutomationService({
      registry, store: current, runOwnerRecheckDelayMs: 5_000,
      runOwnerLiveness: (owner) => owner.instanceId === deadOwner.instanceId ? previousState : "alive",
    });
    try {
      service.start();
      previousState = "dead";
      await vi.advanceTimersByTimeAsync(dueIn);
      expect(current.getRun("recovery-unconfirmed")?.status).toBe("pending");
      await vi.advanceTimersByTimeAsync(5_000 - dueIn);
      expect(current.getRun("recovery-unconfirmed")).toMatchObject({ status: "running", resumedAt: now + 5_000 });
    } finally {
      service.dispose();
      vi.useRealTimers();
    }
  });

  it("dispatches the adopted run under the new owner and reports the ambiguous run", async () => {
    seedPreviousProcessRuns();
    const previous = new AutomationStore(stateDb, { runOwner: deadOwner });
    previous.createRun({
      id: "run-unstarted",
      automationId: "automation-0",
      trigger: "manual",
      recoverOnRestart: true,
      now: 2_110,
    });
    const owner = { instanceId: "runtime-v2-current", processId: 4_243, startedAt: 3_000 };
    const current = new AutomationStore(stateDb, { runOwner: owner });
    const provider = vi.fn(async ({ run }: { run: { id: string } }) => {
      expect(current.getRun(run.id)).toMatchObject({ status: "running", owner, resumedAt: 3_000 });
      return {
        status: "started" as const, queueEntryId: "queue-resumed", turnId: "turn-resumed",
      };
    });
    const service = new DesktopAutomationService({
      registry, store: current, now: () => 3_000,
      runOwnerLiveness: (candidate) => candidate.instanceId === owner.instanceId ? "alive" : "dead",
      scheduler: { runner: { submitRun: provider } },
    });
    automationLoggerMock.info.mockClear();
    try {
      service.start();
      await vi.waitFor(() => {
        expect(current.getRun("run-unstarted")).toMatchObject({
          status: "running", backendTurnId: "turn-resumed", resumedAt: 3_000,
        });
        expect(runUpdates()).toHaveLength(2);
      });
      expect(provider).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        run: expect.objectContaining({ id: "run-unstarted" }),
      }));
      expect(current.getRun("run-running")).toMatchObject({ status: "failed", failureReason: "interrupted" });
      expect(automationLoggerMock.info.mock.calls).toEqual([
        ["automation startup reconcile finished", expect.objectContaining({
          resumedRunCount: 1, interruptedRunCount: 2,
        })],
      ]);
    } finally {
      service.dispose();
    }
  });

  it("reports each run the previous process left unfinished as a failed run on its Agent thread", async () => {
    seedPreviousProcessRuns();
    const done = store.getRun("run-done");
    const service = new DesktopAutomationService({ registry, store, runOwnerLiveness: () => "dead" });
    automationLoggerMock.info.mockClear();
    try {
      service.start();
      await vi.waitFor(() => expect(runUpdates()).toHaveLength(2));

      // The event a failed run publishes: status `failed` on the Agent thread
      // that owns the automation. Messaging and the renderer key off it.
      expect(runUpdates()).toEqual([
        {
          backend: "codex",
          notification: {
            method: "automation/run/updated",
            params: expect.objectContaining({
              automationId: "automation-0",
              automationName: "Morning digest",
              runId: "run-running",
              status: "failed",
              threadId: "agent-thread-0",
            }),
          },
        },
        {
          backend: "codex",
          notification: {
            method: "automation/run/updated",
            params: expect.objectContaining({
              automationId: "automation-1",
              runId: "run-queued",
              status: "failed",
              threadId: "agent-thread-1",
            }),
          },
        },
      ]);
      // What the Agent thread's strip reads to draw its failed-run row.
      for (const [index, runId] of ["run-running", "run-queued"].entries()) {
        expect(service.list({ backend: "codex", threadId: `agent-thread-${index}` }).automations)
          .toEqual([expect.objectContaining({ lastRunStatus: "failed", lastRunId: runId })]);
        expect(store.getRun(runId)).toMatchObject({ status: "failed", failureReason: "interrupted" });
        expect(store.getRunArtifact(runId)).toMatchObject({
          status: "failed",
          errorMessage: "PwrAgent stopped before this automation run finished. The run was not resumed.",
        });
      }
      // The bound conversation's notice reads these; a messaging channel that
      // starts after this event replays it from the same list.
      for (const event of runUpdates()) {
        expect(event.notification.params).toMatchObject({
          errorMessage: "PwrAgent stopped before this automation run finished. The run was not resumed.",
          failureReason: "interrupted",
        });
      }
      expect(service.listInterruptedRunUpdates()).toEqual(runUpdates());
      expect(store.getRun("run-done")).toEqual(done);
      // Nothing is resumed or replayed.
      expect(registry.submitTurn).not.toHaveBeenCalled();
      expect(registry.startAutomationHeadlessTurn).not.toHaveBeenCalled();
      // One lifecycle line at info; per-run detail is debug.
      expect(automationLoggerMock.info.mock.calls).toEqual([
        ["automation startup reconcile finished", {
          interruptedRunCount: 2,
          resumedRunCount: 0,
          liveOwnerRunCount: 0,
          rescheduledAutomationCount: 0,
          unconfirmedOwner: false,
        }],
      ]);
    } finally {
      service.dispose();
    }
  });

  it("leaves a live instance's runs alone and reports nothing", async () => {
    seedPreviousProcessRuns();
    const before = ["run-running", "run-queued", "run-done"].map((id) => store.getRun(id));
    const runOwnerLiveness = vi.fn(() => "alive" as const);
    const service = new DesktopAutomationService({ registry, store, runOwnerLiveness });
    automationLoggerMock.info.mockClear();
    try {
      service.start();
      await Promise.resolve();

      expect(runOwnerLiveness).toHaveBeenCalledWith(deadOwner);
      expect(["run-running", "run-queued", "run-done"].map((id) => store.getRun(id))).toEqual(before);
      expect(runUpdates()).toEqual([]);
      expect(automationLoggerMock.info.mock.calls).toEqual([
        ["automation startup reconcile finished", {
          interruptedRunCount: 0,
          resumedRunCount: 0,
          liveOwnerRunCount: 2,
          rescheduledAutomationCount: 0,
          unconfirmedOwner: false,
        }],
      ]);
      // The first instance's real outcome still lands.
      store.markRunTerminal({ runId: "run-running", status: "completed", now: 9_000 });
      expect(store.getRun("run-running")?.status).toBe("completed");
    } finally {
      service.dispose();
    }
  });

  // A process ID that is alive with no fresh marker is either a live owner
  // whose marker aged out (the machine just woke) or a reused process ID.
  it("gives an unconfirmed owner one heartbeat window and leaves its runs alone once it proves alive", async () => {
    seedPreviousProcessRuns();
    const before = ["run-running", "run-queued"].map((id) => store.getRun(id));
    const runOwnerLiveness = vi.fn()
      .mockReturnValueOnce("unconfirmed")
      .mockReturnValue("alive");
    const service = new DesktopAutomationService({
      registry, store, runOwnerLiveness, runOwnerRecheckDelayMs: 5,
    });
    try {
      service.start();
      expect(["run-running", "run-queued"].map((id) => store.getRun(id))).toEqual(before);
      // start() asks once per distinct owner; the recheck asks again.
      await vi.waitFor(() => expect(runOwnerLiveness.mock.calls.length).toBeGreaterThanOrEqual(2));
      expect(["run-running", "run-queued"].map((id) => store.getRun(id))).toEqual(before);
      expect(runUpdates()).toEqual([]);
    } finally {
      service.dispose();
    }
  });

  it("interrupts an unconfirmed owner's runs when it still has no marker after the window", async () => {
    seedPreviousProcessRuns();
    const service = new DesktopAutomationService({
      registry, store, runOwnerLiveness: () => "unconfirmed", runOwnerRecheckDelayMs: 5,
    });
    try {
      service.start();
      expect(store.getRun("run-running")?.status).toBe("running");
      expect(runUpdates()).toEqual([]);

      await vi.waitFor(() => expect(runUpdates()).toHaveLength(2));
      expect(store.getRun("run-running")).toMatchObject({ status: "failed", failureReason: "interrupted" });
      expect(store.getRun("run-queued")).toMatchObject({ status: "failed", failureReason: "interrupted" });
    } finally {
      service.dispose();
    }
  });

  it("reports an interrupted run that a previous launch stopped before reporting, exactly once", async () => {
    seedPreviousProcessRuns();
    // The previous launch committed the interruption and then stopped.
    expect(store.reconcileStartup({ now: 5_000 }).interruptedRuns).toHaveLength(2);
    expect(store.listUnreportedInterruptedRuns().map((run) => run.id)).toEqual(["run-running", "run-queued"]);

    const first = new DesktopAutomationService({ registry, store, runOwnerLiveness: () => "dead" });
    try {
      first.start();
      await vi.waitFor(() => expect(runUpdates()).toHaveLength(2));
    } finally {
      first.dispose();
    }
    expect(store.listUnreportedInterruptedRuns()).toEqual([]);

    const second = new DesktopAutomationService({ registry, store, runOwnerLiveness: () => "dead" });
    try {
      second.start();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(runUpdates()).toHaveLength(2);
    } finally {
      second.dispose();
    }
  });
});
