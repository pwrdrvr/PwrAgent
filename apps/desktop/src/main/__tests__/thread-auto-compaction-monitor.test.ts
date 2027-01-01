import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { AcpSessionMetadata } from "@pwragent/owner-core/acp-storage";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AcpBackendId, AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopAutoCompactionRule } from "@pwragent/shared/auto-compaction";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import { ThreadCorrespondenceStore } from "../app-server/thread-correspondence-store";
import { buildTurnUserMessageOriginId } from "../app-server/thread-transcript-helpers";
import {
  AUTO_COMPACTION_CONTINUATION_TEXT,
  AUTO_COMPACTION_IDLE_RETRY_MS,
  createRegistryAutoCompactionMonitor,
  readCodexContextFill,
  type AutoCompactionRegistry,
} from "../app-server/thread-auto-compaction-monitor";
import { AUTO_COMPACTION_ORIGIN } from "../app-server/host-notice-steer-origins";
import {
  createAcpAvailableCommandsStoreMock,
  createKimiAcpRegistry,
  createOverlayStoreMock,
  toTestRepositoryPath,
} from "./helpers/backend-registry-fixture";

const NEON_WINDOW = 1_048_576;

const proactiveGemini: DesktopAutoCompactionRule = {
  provider: "acp:antigravity",
  model: "gemini-*",
  enabled: true,
  contextWindowTokens: 512_000,
  preSleepMinTokens: 150_000,
  idleBeforeCacheExpiry: true,
  idleMinTokens: 150_000,
};

function fakeRegistry(options: {
  backend?: string;
  model?: string;
  canSteer?: boolean;
  canStart?: "yes" | "blocked" | "unsupported";
  reportsFillOnNextTurn?: boolean;
} = {}) {
  let listener: ((event: AgentEvent) => void | Promise<void>) | undefined;
  let activeTurn: string | undefined;
  const published: AgentEvent[] = [];
  const registry = {
    onEvent: vi.fn((next: (event: AgentEvent) => void | Promise<void>) => {
      listener = next;
      return () => { listener = undefined; };
    }),
    getActiveTurnForThread: vi.fn(() => (activeTurn ? { turnId: activeTurn } : undefined)),
    autoCompactionSupport: vi.fn(() => ({
      canSteer: options.canSteer ?? true,
      canStart: options.canStart ?? "yes",
      ...(options.reportsFillOnNextTurn ? { reportsFillOnNextTurn: true } : {}),
    })),
    resolveAutoCompactionModel: vi.fn<AutoCompactionRegistry["resolveAutoCompactionModel"]>(
      async () => options.model ?? "gemini-4-neon-high",
    ),
    startAutoCompaction: vi.fn<AutoCompactionRegistry["startAutoCompaction"]>(
      async () => ({ status: "started", turnId: "turn-compact" }),
    ),
    steerTurn: vi.fn(async (): Promise<{ disposition: "steered" | "queued" | "held" }> => ({ disposition: "steered" })),
    submitTurnIfIdle: vi.fn(async () => ({ status: "started" })),
    continuationMessageOrigin: async (notice: AppServerThreadMessageOrigin) => notice,
    publishLocalEvent: vi.fn(async (event: AgentEvent) => { published.push(event); }),
  } satisfies AutoCompactionRegistry;
  const backend = (options.backend ?? "acp:antigravity") as AgentEvent["backend"];
  const emit = (notification: AgentEvent["notification"], extra: Partial<AgentEvent> = {}) => {
    void listener?.({ backend, notification, ...extra });
  };
  return {
    registry,
    published,
    backend,
    setActiveTurn: (turnId: string | undefined) => { activeTurn = turnId; },
    fill: (usedTokens: number, modelContextWindow = NEON_WINDOW) => emit({
      method: "thread/contextWindow/updated",
      params: { threadId: "thread-1", usedTokens, modelContextWindow },
    }),
    turnStarted: (turnId: string) => {
      activeTurn = turnId;
      emit({ method: "turn/started", params: { threadId: "thread-1", turnId, turn: { id: turnId } } });
    },
    turnCompleted: (turnId: string) => {
      activeTurn = undefined;
      emit({
        method: "turn/completed",
        params: { threadId: "thread-1", turnId, turn: { id: turnId, status: "completed" } },
      } as AgentEvent["notification"]);
    },
    turnCancelled: (turnId: string) => {
      activeTurn = undefined;
      emit({
        method: "turn/cancelled",
        params: { threadId: "thread-1", turnId, turn: { id: turnId, status: "cancelled" } },
      } as AgentEvent["notification"]);
    },
    emit,
  };
}

function start(world: ReturnType<typeof fakeRegistry>, saved: DesktopAutoCompactionRule[] = []) {
  const monitor = createRegistryAutoCompactionMonitor({
    registry: world.registry,
    resolveSavedRules: () => saved,
    log: { info: vi.fn(), warn: vi.fn() },
  });
  monitor.start();
  return monitor;
}

describe("ThreadAutoCompactionMonitor", () => {
  it.each([
    ["acp:antigravity", "gemini-4-neon-high", 179_474, []],
    ["codex", "gpt-6.2-sol", 450_000, []],
    ["claude", "claude-sonnet", 159_999, [{ provider: "claude", model: "*", enabled: true, contextWindowTokens: 200_000 }]],
    ["acp:kimi", "kimi", 159_999, [{ provider: "*", model: "*", enabled: true, contextWindowTokens: 200_000 }]],
    ["acp:antigravity", "gemini-4-neon-high", 179_474, [{
      provider: "acp:antigravity", model: "gemini-*", enabled: true, contextWindowTokens: 300_000,
      compactAtPercent: 70, idleBeforeCacheExpiry: true, idleCacheTtlMinutes: 5, idleLeadMinutes: 2, idleMinTokens: 150_000,
    }]],
  ] as const)("keeps %s %s at %i tokens through waits and idle time without an opt-in (case %#)", async (backend, model, tokens, saved) => {
    const world = fakeRegistry({ backend, model });
    const setTimer = vi.fn(() => 1);
    const monitor = createRegistryAutoCompactionMonitor({
      registry: world.registry,
      resolveSavedRules: () => saved,
      log: { info: vi.fn(), warn: vi.fn() },
      setTimer,
    });
    monitor.start();
    onTestFinished(() => monitor.dispose());
    const target = { backend: world.backend, threadId: "thread-1" };
    world.turnStarted("work");
    monitor.notePendingWait(target);
    world.fill(tokens);
    await monitor.idle();
    monitor.notePendingWait(target);
    world.turnCompleted("work");
    await monitor.idle();
    monitor.notePendingWait(target);
    await monitor.idle();
    expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();
    expect(world.registry.steerTurn).not.toHaveBeenCalled();
    expect(setTimer).not.toHaveBeenCalled();
  });

  it("steers /compact into a running Gemini 4 Neon turn past 409,600 tokens, once, then continues the work", async () => {
    const world = fakeRegistry();
    const monitor = start(world);
    world.turnStarted("turn-1");
    world.fill(300_000);
    world.fill(412_000);
    world.fill(415_000);
    await monitor.idle();

    expect(world.registry.steerTurn).toHaveBeenCalledTimes(1);
    expect(world.registry.steerTurn).toHaveBeenCalledWith(expect.objectContaining({
      backend: "acp:antigravity",
      threadId: "thread-1",
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: "/compact" }],
    }), AUTO_COMPACTION_ORIGIN);
    expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("compacting");

    world.fill(61_000);
    await monitor.idle();
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("resume");
    world.turnCompleted("turn-1");
    await monitor.idle();
    expect(world.registry.submitTurnIfIdle).toHaveBeenCalledWith(expect.objectContaining({
      input: [{ type: "text", text: AUTO_COMPACTION_CONTINUATION_TEXT }],
      messageOrigin: AUTO_COMPACTION_ORIGIN,
    }));
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("armed");
    expect(world.published.map((event) => (event.notification.params as { phase: string }).phase))
      .toEqual(["armed", "steering", "compacting", "resume", "armed"]);
    monitor.dispose();
  });

  it("keeps an open steer when the rules change, so its answer is not dropped and no second /compact goes out", async () => {
    const world = fakeRegistry();
    let answerSteer: (() => void) | undefined;
    world.registry.steerTurn.mockImplementationOnce(() => new Promise((resolve) => {
      answerSteer = () => resolve({ disposition: "steered" });
    }));
    let saved: DesktopAutoCompactionRule[] = [];
    const monitor = createRegistryAutoCompactionMonitor({
      registry: world.registry,
      resolveSavedRules: () => saved,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    monitor.start();
    world.turnStarted("turn-1");
    world.fill(412_000);
    await vi.waitFor(() => expect(answerSteer).toBeDefined());
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("steering");

    // Another thread's fill picks up a rule saved meanwhile.
    saved = [{ provider: "codex", model: "gpt-5", enabled: true }];
    world.emit({
      method: "thread/contextWindow/updated",
      params: { threadId: "thread-2", usedTokens: 100_000, modelContextWindow: NEON_WINDOW },
    });
    await vi.waitFor(() => expect(monitor.stateFor(world.backend, "thread-2")?.lastFill).toBe(100_000));

    answerSteer?.();
    await monitor.idle();
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("compacting");
    world.fill(415_000);
    await monitor.idle();
    expect(world.registry.steerTurn).toHaveBeenCalledTimes(1);
    monitor.dispose();
  });

  it("starts one compaction between turns when the provider cannot steer", async () => {
    const world = fakeRegistry({ canSteer: false });
    const monitor = start(world);
    world.turnStarted("turn-1");
    world.fill(450_000);
    await monitor.idle();
    expect(world.registry.steerTurn).not.toHaveBeenCalled();
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("due");
    world.turnCompleted("turn-1");
    world.fill(450_000);
    await monitor.idle();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    expect(world.registry.startAutoCompaction).toHaveBeenCalledWith({
      backend: "acp:antigravity",
      threadId: "thread-1",
      messageOrigin: AUTO_COMPACTION_ORIGIN,
    });
    monitor.dispose();
  });

  it("waits, without counting a refusal, while the thread is busy", async () => {
    const world = fakeRegistry({ canSteer: false });
    world.registry.startAutoCompaction.mockResolvedValueOnce({ status: "busy" } as never);
    const monitor = start(world);
    world.fill(450_000);
    await monitor.idle();
    expect(monitor.stateFor(world.backend, "thread-1")).toMatchObject({ phase: "due" });
    expect(monitor.stateFor(world.backend, "thread-1")?.refusals).toBeUndefined();
    world.turnStarted("turn-2");
    world.turnCompleted("turn-2");
    await monitor.idle();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(2);
    monitor.dispose();
  });

  it("does not request another idle compact until the ACP transfer is ready", async () => {
    const world = fakeRegistry({ canSteer: false });
    const blocked = Promise.withResolvers<void>();
    const busy = { status: "busy", ready: blocked.promise } as const;
    world.registry.startAutoCompaction.mockResolvedValueOnce(busy).mockResolvedValueOnce(busy);
    const monitor = start(world);
    onTestFinished(() => monitor.dispose());
    world.fill(435_964);
    await monitor.idle();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 100; index += 1) {
      world.fill(435_964 + index % 2);
    }
    await monitor.idle();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    expect(monitor.stateFor(world.backend, "thread-1")?.refusals).toBeUndefined();

    world.registry.startAutoCompaction.mockReset()
      .mockResolvedValue({ status: "started", turnId: "turn-compact" });
    blocked.resolve();
    await Promise.resolve();
    await monitor.idle();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("compacting");
  });

  it("leaves models no rule covers alone, and honors a saved rule that turns the Gemini default off", async () => {
    const claude = fakeRegistry({ model: "claude-sonnet-5-5" });
    const first = start(claude);
    claude.fill(900_000);
    await first.idle();
    expect(claude.registry.startAutoCompaction).not.toHaveBeenCalled();
    expect(claude.published).toEqual([]);
    first.dispose();

    const off = fakeRegistry();
    const second = start(off, [{ provider: "acp:antigravity", model: "gemini-*", enabled: false }]);
    off.fill(900_000);
    await second.idle();
    expect(off.registry.startAutoCompaction).not.toHaveBeenCalled();
    second.dispose();
  });

  it("ignores events a federation peer relays", async () => {
    const world = fakeRegistry();
    const monitor = start(world);
    world.emit(
      { method: "thread/contextWindow/updated", params: { threadId: "thread-1", usedTokens: 900_000, modelContextWindow: NEON_WINDOW } },
      { federationTarget: { scope: "remote", instanceId: "peer" } as AgentEvent["federationTarget"] },
    );
    await monitor.idle();
    expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();
    monitor.dispose();
  });

  it.each(["model lookup", "status publish"])("does not dispatch a removed rule after a delayed %s", async (delay) => {
    const world = fakeRegistry({ backend: "codex", canSteer: false });
    const gate = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    const pause = () => {
      started.resolve();
      return gate.promise;
    };
    if (delay === "model lookup") world.registry.resolveAutoCompactionModel.mockImplementationOnce(pause);
    else world.registry.publishLocalEvent.mockImplementationOnce(async () => { await pause(); });
    let rules: DesktopAutoCompactionRule[] = [{ provider: "codex", model: "*", enabled: true, contextWindowTokens: 200_000 }];
    const monitor = createRegistryAutoCompactionMonitor({
      registry: world.registry,
      resolveSavedRules: () => rules,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    monitor.start();
    onTestFinished(() => monitor.dispose());
    world.emit({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        tokenUsage: { last: { totalTokens: 450_000 }, modelContextWindow: 1_000_000 },
      },
    } as AgentEvent["notification"]);
    await started.promise;
    rules = [];
    gate.resolve("gpt-6.2-sol");
    await monitor.idle();
    expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();
    world.fill(450_001);
    await monitor.idle();
    expect(world.registry.resolveAutoCompactionModel).toHaveBeenCalledTimes(1);
  });

  it("skips model lookups and allocations on unconfigured Codex usage streams", async () => {
    const world = fakeRegistry({ backend: "codex", canSteer: false });
    const monitor = start(world);
    onTestFinished(() => monitor.dispose());
    for (const threadId of ["a", "b"]) {
      for (let i = 0; i < 3; i += 1) {
        world.emit({
          method: "thread/tokenUsage/updated",
          params: {
            threadId,
            tokenUsage: { last: { totalTokens: 450_000 + i }, modelContextWindow: 1_000_000 },
          },
        } as AgentEvent["notification"]);
        monitor.notePendingWait({ backend: "codex", threadId });
      }
    }
    await monitor.idle();
    expect(world.registry.resolveAutoCompactionModel).not.toHaveBeenCalled();
    expect(monitor.stateFor("codex", "a")).toBeUndefined();
    expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();
  });

  it("reads Codex context fill from the last request against the model window", () => {
    expect(readCodexContextFill({
      total: { totalTokens: 900_000 },
      last: { totalTokens: 120_000 },
      modelContextWindow: 272_000,
    })).toEqual({ usedTokens: 120_000, reportedContextWindow: 272_000 });
    expect(readCodexContextFill({ last: { totalTokens: 1 } })).toBeUndefined();
  });

  it("continues immediately on Antigravity after steered /compact emits a higher summarization fill, then re-arms on the continuation turn", async () => {
    const world = fakeRegistry({ reportsFillOnNextTurn: true });
    const monitor = start(world);
    const steeredTurnId = "pending:thread-1:1";
    world.turnStarted(steeredTurnId);
    world.fill(412_000);
    await monitor.idle();

    expect(world.registry.steerTurn).toHaveBeenCalledTimes(1);
    expect(world.registry.steerTurn).toHaveBeenCalledWith(
      expect.objectContaining({ expectedTurnId: steeredTurnId }),
      AUTO_COMPACTION_ORIGIN,
    );
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("compacting");

    // Antigravity emits the summarization call's higher usage_update right before turn/completed.
    world.fill(425_000);
    world.turnCompleted(steeredTurnId);
    await monitor.idle();

    expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();
    expect(world.registry.submitTurnIfIdle).toHaveBeenCalledTimes(1);
    expect(world.registry.submitTurnIfIdle).toHaveBeenCalledWith(expect.objectContaining({
      input: [{ type: "text", text: AUTO_COMPACTION_CONTINUATION_TEXT }],
      messageOrigin: AUTO_COMPACTION_ORIGIN,
    }));
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("verifying");

    // The continuation turn's first usage_update reports the actual compacted fill.
    world.turnStarted("pending:thread-1:2");
    world.fill(21_436);
    await monitor.idle();
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("armed");
    expect(world.published.map((event) => (event.notification.params as { phase: string }).phase))
      .toEqual(["steering", "compacting", "verifying", "armed"]);
    monitor.dispose();
  });

  it("clears compacting immediately and skips continuation when an Antigravity steered /compact resumes post-compaction work in the same turn", async () => {
    const world = fakeRegistry({ reportsFillOnNextTurn: true });
    const monitor = start(world);
    onTestFinished(() => monitor.dispose());
    const steeredTurnId = "pending:thread-1:1";
    world.turnStarted(steeredTurnId);
    world.fill(412_012);
    await monitor.idle();
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("compacting");

    // Compaction summary call is flushed as source="compaction", followed immediately by the
    // continued turn's lowered ordinary context fill (10% of 1M).
    world.emit({
      method: "thread/contextWindow/updated",
      params: {
        threadId: "thread-1",
        turnId: steeredTurnId,
        usedTokens: 425_000,
        modelContextWindow: 1_048_576,
        source: "compaction",
      },
    });
    world.fill(104_858, 1_048_576);
    await monitor.idle();

    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("armed");
    expect(world.published.map((event) => (event.notification.params as { phase: string }).phase))
      .toEqual(["steering", "compacting", "armed"]);

    // When the turn later finishes its post-compaction work, no redundant continuation is sent.
    world.turnCompleted(steeredTurnId);
    await monitor.idle();
    expect(world.registry.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("armed");
  });

  it("forwards source=compaction summary updates to settle in-turn no-shrink and idle-start Antigravity continuations", async () => {
    // 1) Steered compaction whose post-summary ordinary fill stays above trigger -> held(no-shrink).
    const steeredWorld = fakeRegistry({ reportsFillOnNextTurn: true });
    const steeredMonitor = start(steeredWorld);
    onTestFinished(() => steeredMonitor.dispose());
    const steeredTurnId = "pending:thread-1:1";
    steeredWorld.turnStarted(steeredTurnId);
    steeredWorld.fill(412_012);
    await steeredMonitor.idle();
    expect(steeredMonitor.stateFor(steeredWorld.backend, "thread-1")?.phase).toBe("compacting");

    steeredWorld.emit({
      method: "thread/contextWindow/updated",
      params: {
        threadId: "thread-1",
        turnId: steeredTurnId,
        usedTokens: 425_000,
        modelContextWindow: 1_048_576,
        source: "compaction",
      },
    });
    steeredWorld.fill(415_000, 1_048_576);
    await steeredMonitor.idle();
    expect(steeredMonitor.stateFor(steeredWorld.backend, "thread-1")).toMatchObject({
      phase: "held",
      heldReason: "no-shrink",
    });

    // 2) Idle-started compaction turn that continues post-compaction work after source=compaction -> armed.
    const idleWorld = fakeRegistry({ canSteer: false, reportsFillOnNextTurn: true });
    const compactTurnId = "pending:thread-1:2";
    idleWorld.registry.startAutoCompaction.mockResolvedValueOnce({ status: "started", turnId: compactTurnId });
    const idleMonitor = start(idleWorld);
    onTestFinished(() => idleMonitor.dispose());
    idleWorld.fill(412_012);
    await idleMonitor.idle();
    idleWorld.turnStarted(compactTurnId);
    await idleMonitor.idle();
    expect(idleMonitor.stateFor(idleWorld.backend, "thread-1")?.phase).toBe("compacting");

    idleWorld.emit({
      method: "thread/contextWindow/updated",
      params: {
        threadId: "thread-1",
        turnId: compactTurnId,
        usedTokens: 425_000,
        modelContextWindow: 1_048_576,
        source: "compaction",
      },
    });
    idleWorld.fill(104_858, 1_048_576);
    await idleMonitor.idle();
    expect(idleMonitor.stateFor(idleWorld.backend, "thread-1")).toMatchObject({
      phase: "armed",
      lastFill: 104_858,
    });
  });

  it.each([
    { nextFill: 21_436, phase: "armed" },
    { nextFill: 430_000, phase: "held" },
  ])("verifies idle ACP compaction against the next prompt's $nextFill-token report", async ({ nextFill, phase }) => {
    const world = fakeRegistry({ canSteer: false, reportsFillOnNextTurn: true });
    const originalTurnId = "pending:thread-1:1";
    const compactTurnId = "pending:thread-1:2";
    const nextTurnId = "pending:thread-1:3";
    world.registry.startAutoCompaction.mockResolvedValueOnce({ status: "started", turnId: compactTurnId });
    const monitor = start(world);
    onTestFinished(() => monitor.dispose());

    world.turnStarted(originalTurnId);
    world.fill(452_345);
    world.turnCompleted(originalTurnId);
    await monitor.idle();
    world.turnStarted(compactTurnId);
    world.fill(457_959);
    // A delayed terminal from the previous prompt cannot complete /compact.
    world.emit({
      method: "turn/completed",
      params: { threadId: "thread-1", turnId: originalTurnId, turn: { id: originalTurnId, status: "completed", output: [] } },
    });
    await monitor.idle();
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("compacting");

    world.turnCompleted(compactTurnId);
    await monitor.idle();
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("verifying");
    expect(world.registry.submitTurnIfIdle).not.toHaveBeenCalled();

    for (const source of ["compaction", "session"] as const) {
      world.emit({ method: "thread/contextWindow/updated", params: {
        threadId: "thread-1", turnId: nextTurnId, usedTokens: 1_000, modelContextWindow: 512_000, source,
      } });
    }
    await monitor.idle();
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("verifying");

    // The next prompt may have settled by the time the monitor handles its fill.
    world.turnStarted(nextTurnId);
    world.fill(nextFill);
    world.turnCompleted(nextTurnId);
    await monitor.idle();
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe(phase);
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
  });

  it.each(["queued", "held"] as const)("does not accept a %s /compact as delivered to the active turn", async (disposition) => {
    const world = fakeRegistry({ reportsFillOnNextTurn: true });
    world.registry.steerTurn.mockResolvedValueOnce({ disposition });
    const monitor = start(world);
    onTestFinished(() => monitor.dispose());
    const turnId = "pending:thread-1:1";

    world.turnStarted(turnId);
    world.fill(452_345);
    await monitor.idle();
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("due");

    // A queue hold lets the monitor try the idle path. An existing queued
    // prompt makes that same path busy, so the monitor cannot add a duplicate.
    if (disposition === "queued") world.registry.startAutoCompaction.mockResolvedValueOnce({ status: "busy" } as never);
    world.turnCompleted(turnId);
    await monitor.idle();
    expect(world.registry.submitTurnIfIdle).not.toHaveBeenCalled();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    expect(monitor.stateFor(world.backend, "thread-1")?.phase)
      .toBe(disposition === "held" ? "compacting" : "due");
  });

  it("clears compacting immediately without a continuation or delayed idle retry when a steered Antigravity /compact turn is cancelled", async () => {
    vi.useFakeTimers();
    try {
      const world = fakeRegistry({ reportsFillOnNextTurn: true });
      const monitor = start(world);
      world.turnStarted("turn-1");
      world.fill(412_000);
      await monitor.idle();
      world.turnCancelled("turn-1");
      await monitor.idle();

      expect(world.registry.submitTurnIfIdle).not.toHaveBeenCalled();
      expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("armed");

      // Advancing past the 15s settle timeout must not start an unrequested idle /compact.
      await vi.advanceTimersByTimeAsync(20_000);
      await monitor.idle();
      expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();
      expect(world.registry.submitTurnIfIdle).not.toHaveBeenCalled();
      expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("armed");
      monitor.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("ACP registry cache fallback and shared /compact dispatch", () => {
  const ANTIGRAVITY: AcpBackendId = "acp:antigravity";
  const SESSION_ID = "antigravity-auto-compact-1";
  const CWD = "/Users/test/repo";
  const registries: DesktopBackendRegistry[] = [];

  afterEach(async () => {
    await Promise.all(registries.splice(0).map((registry) => registry.close()));
  });

  function acpSession(overrides: Partial<AcpSessionMetadata> = {}): AcpSessionMetadata {
    return {
      backendId: ANTIGRAVITY,
      sessionId: SESSION_ID,
      title: "Antigravity thread",
      cwd: CWD,
      createdAt: 1000,
      updatedAt: 1000,
      executionMode: "default",
      status: "idle",
      ...overrides,
    };
  }

  it("uses the repo command cache for autoCompactionSupport and dispatches alias-matched ACP /compact through the shared compact path", async () => {
    const startPrompt = vi.fn(() => ({ sessionId: SESSION_ID, turnId: "compact-turn-cache" }));
    const startSession = vi.fn();
    const correspondenceDir = mkdtempSync(path.join(os.tmpdir(), "pwragent-auto-compact-stack-"));
    onTestFinished(() => rmSync(correspondenceDir, { recursive: true, force: true }));
    const correspondenceStore = new ThreadCorrespondenceStore(correspondenceDir);
    correspondenceStore.record({
      id: "stack:auto-op-1:layer",
      source: { backend: ANTIGRAVITY, threadId: SESSION_ID },
      destination: { backend: ANTIGRAVITY, threadId: SESSION_ID, title: "Antigravity thread" },
      input: [],
      createdAt: 1000,
      state: "started",
      stackNotice: {
        opId: "auto-op-1",
        kind: "restack",
        branch: "layer",
        stack: "stack",
        by: { threadId: "lead", actor: "agent" },
        from: "old",
        to: "new",
        changedFiles: ["src/foo.ts"],
        staleReads: ["src/foo.ts"],
        undo: "refs/pwragent/undo/auto-op-1",
      },
    });
    const overlayStore = createOverlayStoreMock({
      overlays: {
        [`${ANTIGRAVITY}:${SESSION_ID}`]: {
          backend: ANTIGRAVITY,
          threadId: SESSION_ID,
          executionMode: "default",
          model: "gemini-4-neon-high",
          extraLinkedDirectories: [],
        },
      },
    });
    const availableCommandsStore = createAcpAvailableCommandsStoreMock([
      {
        backendId: ANTIGRAVITY,
        repositoryPath: toTestRepositoryPath(CWD),
        observedAt: 1000,
        commands: [
          {
            name: "summarize",
            aliases: ["compact"],
            backend: ANTIGRAVITY,
            scope: "session",
            source: "provider",
          },
        ],
      },
    ]);
    const fixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      sessionId: SESSION_ID,
      sessions: [acpSession({ availableCommands: [] })],
      acpAvailableCommandsStore: availableCommandsStore,
      correspondenceStore,
      overlayStore,
      startPrompt,
      startSession,
    });
    registries.push(fixture.registry);

    await expect(
      fixture.registry.autoCompactionSupport({ backend: ANTIGRAVITY, threadId: SESSION_ID }),
    ).resolves.toEqual({ canSteer: false, canStart: "yes", reportsFillOnNextTurn: true });
    expect(startSession).not.toHaveBeenCalled();

    const monitor = createRegistryAutoCompactionMonitor({
      registry: fixture.registry,
      resolveSavedRules: () => [],
      log: { info: () => {}, warn: () => {} },
    });
    monitor.start();
    try {
      await fixture.registry.publishLocalEvent({
        backend: ANTIGRAVITY,
        notification: {
          method: "thread/contextWindow/updated",
          params: { threadId: SESSION_ID, usedTokens: 450_000, modelContextWindow: NEON_WINDOW },
        },
      });
      await monitor.idle();

      expect(startSession).not.toHaveBeenCalled();
      expect(startPrompt).toHaveBeenCalledTimes(1);
      expect(startPrompt).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: SESSION_ID,
          prompt: "/summarize",
          isCompactCommand: true,
        }),
      );
      expect(
        correspondenceStore.pendingStackNotices({ backend: ANTIGRAVITY, threadId: SESSION_ID }),
      ).toHaveLength(1);
      const messageOriginId = buildTurnUserMessageOriginId("compact-turn-cache");
      expect(
        await overlayStore.readThreadMessageOrigins?.({
          backend: ANTIGRAVITY,
          threadId: SESSION_ID,
          messageIds: [messageOriginId],
        }),
      ).toEqual({
        // No turn was seen before this compaction, so nobody can be named for it.
        [messageOriginId]: { ...AUTO_COMPACTION_ORIGIN, causalMessagingAmbiguous: true },
      });
    } finally {
      monitor.dispose();
    }
  });

  it("reports unsupported when an unadvertised ACP session's repo cache lacks compact", async () => {
    const startPrompt = vi.fn(() => ({ sessionId: SESSION_ID, turnId: "unused" }));
    const startSession = vi.fn();
    const availableCommandsStore = createAcpAvailableCommandsStoreMock([
      {
        backendId: ANTIGRAVITY,
        repositoryPath: toTestRepositoryPath(CWD),
        observedAt: 1000,
        commands: [
          {
            name: "plan",
            backend: ANTIGRAVITY,
            scope: "session",
            source: "provider",
          },
        ],
      },
    ]);
    const fixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      sessionId: SESSION_ID,
      sessions: [acpSession({ availableCommands: [] })],
      acpAvailableCommandsStore: availableCommandsStore,
      overlayStore: createOverlayStoreMock({
        overlays: {
          [`${ANTIGRAVITY}:${SESSION_ID}`]: {
            backend: ANTIGRAVITY,
            threadId: SESSION_ID,
            executionMode: "default",
            model: "gemini-4-neon-high",
            extraLinkedDirectories: [],
          },
        },
      }),
      startPrompt,
      startSession,
    });
    registries.push(fixture.registry);

    await expect(
      fixture.registry.autoCompactionSupport({ backend: ANTIGRAVITY, threadId: SESSION_ID }),
    ).resolves.toEqual({ canSteer: false, canStart: "unsupported" });
    expect(startSession).not.toHaveBeenCalled();

    const monitor = createRegistryAutoCompactionMonitor({
      registry: fixture.registry,
      resolveSavedRules: () => [],
      log: { info: () => {}, warn: () => {} },
    });
    monitor.start();
    try {
      await fixture.registry.publishLocalEvent({
        backend: ANTIGRAVITY,
        notification: {
          method: "thread/contextWindow/updated",
          params: { threadId: SESSION_ID, usedTokens: 450_000, modelContextWindow: NEON_WINDOW },
        },
      });
      await monitor.idle();

      expect(monitor.stateFor(ANTIGRAVITY, SESSION_ID)).toMatchObject({
        phase: "held",
        heldReason: "unsupported",
      });
      expect(startPrompt).not.toHaveBeenCalled();
      expect(startSession).not.toHaveBeenCalled();
    } finally {
      monitor.dispose();
    }
  });

  it("stays blocked without probing when neither live commands nor repo cache exist, then dispatches once cached", async () => {
    const startPrompt = vi.fn(() => ({ sessionId: SESSION_ID, turnId: "compact-turn-later" }));
    const startSession = vi.fn();
    const availableCommandsStore = createAcpAvailableCommandsStoreMock([]);
    const fixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      sessionId: SESSION_ID,
      sessions: [acpSession({ availableCommands: [] })],
      acpAvailableCommandsStore: availableCommandsStore,
      overlayStore: createOverlayStoreMock({
        overlays: {
          [`${ANTIGRAVITY}:${SESSION_ID}`]: {
            backend: ANTIGRAVITY,
            threadId: SESSION_ID,
            executionMode: "default",
            model: "gemini-4-neon-high",
            extraLinkedDirectories: [],
          },
        },
      }),
      startPrompt,
      startSession,
    });
    registries.push(fixture.registry);

    await expect(
      fixture.registry.autoCompactionSupport({ backend: ANTIGRAVITY, threadId: SESSION_ID }),
    ).resolves.toEqual({ canSteer: false, canStart: "blocked" });
    expect(startSession).not.toHaveBeenCalled();

    const monitor = createRegistryAutoCompactionMonitor({
      registry: fixture.registry,
      resolveSavedRules: () => [],
      log: { info: () => {}, warn: () => {} },
    });
    monitor.start();
    try {
      await fixture.registry.publishLocalEvent({
        backend: ANTIGRAVITY,
        notification: {
          method: "thread/contextWindow/updated",
          params: { threadId: SESSION_ID, usedTokens: 450_000, modelContextWindow: NEON_WINDOW },
        },
      });
      await monitor.idle();
      expect(monitor.stateFor(ANTIGRAVITY, SESSION_ID)?.phase).toBe("due");
      expect(startPrompt).not.toHaveBeenCalled();
      expect(startSession).not.toHaveBeenCalled();

      availableCommandsStore.upsert({
        backendId: ANTIGRAVITY,
        repositoryPath: toTestRepositoryPath(CWD),
        observedAt: 2000,
        commands: [
          {
            name: "compact",
            backend: ANTIGRAVITY,
            scope: "session",
            source: "provider",
          },
        ],
      });

      await fixture.registry.publishLocalEvent({
        backend: ANTIGRAVITY,
        notification: {
          method: "thread/contextWindow/updated",
          params: { threadId: SESSION_ID, usedTokens: 455_000, modelContextWindow: NEON_WINDOW },
        },
      });
      await monitor.idle();

      expect(startPrompt).toHaveBeenCalledTimes(1);
      expect(startPrompt).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: SESSION_ID,
          prompt: "/compact",
          isCompactCommand: true,
        }),
      );
      expect(startSession).not.toHaveBeenCalled();
    } finally {
      monitor.dispose();
    }
  });

  it("answers busy for ACP startAutoCompaction when a turn is running, a queued turn is waiting, or the thread is archived", async () => {
    const startPrompt = vi.fn(() => ({ sessionId: SESSION_ID, turnId: "active-turn-1" }));
    const fixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      sessionId: SESSION_ID,
      sessions: [
        acpSession({
          availableCommands: [
            { name: "compact", backend: ANTIGRAVITY, scope: "session", source: "provider" },
          ],
        }),
      ],
      startPrompt,
    });
    registries.push(fixture.registry);

    // Waiting entry in the thread turn queue (thread is idle, no active turn).
    await fixture.registry.submitHeldTurn({
      queueEntryId: "held-entry-1",
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "Waiting user prompt" }],
      holdReason: "locked",
    });
    await expect(
      fixture.registry.startAutoCompaction({
        backend: ANTIGRAVITY,
        threadId: SESSION_ID,
        messageOrigin: AUTO_COMPACTION_ORIGIN,
      }),
    ).resolves.toEqual({ status: "busy" });
    expect(startPrompt).not.toHaveBeenCalled();

    fixture.registry.cancelQueuedTurn("held-entry-1");

    // Running turn on the ACP thread.
    await fixture.registry.submitTurn({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "In-flight user prompt" }],
    });
    expect(startPrompt).toHaveBeenCalledTimes(1);
    await expect(
      fixture.registry.startAutoCompaction({
        backend: ANTIGRAVITY,
        threadId: SESSION_ID,
        messageOrigin: AUTO_COMPACTION_ORIGIN,
      }),
    ).resolves.toEqual({ status: "busy" });
    expect(startPrompt).toHaveBeenCalledTimes(1);

    // Archived ACP thread answers busy without waking checkout or dispatching.
    const archivedPrompt = vi.fn(() => ({ sessionId: SESSION_ID, turnId: "unused" }));
    const archivedFixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      sessionId: SESSION_ID,
      sessions: [
        acpSession({
          availableCommands: [
            { name: "compact", backend: ANTIGRAVITY, scope: "session", source: "provider" },
          ],
        }),
      ],
      overlayStore: createOverlayStoreMock({
        overlays: {
          [`${ANTIGRAVITY}:${SESSION_ID}`]: {
            backend: ANTIGRAVITY,
            threadId: SESSION_ID,
            executionMode: "default",
            extraLinkedDirectories: [],
            archiveRetentionStartedAt: 1_700_000_000_000,
          },
        },
      }),
      startPrompt: archivedPrompt,
    });
    registries.push(archivedFixture.registry);

    await expect(
      archivedFixture.registry.startAutoCompaction({
        backend: ANTIGRAVITY,
        threadId: SESSION_ID,
        messageOrigin: AUTO_COMPACTION_ORIGIN,
      }),
    ).resolves.toEqual({ status: "busy" });
    expect(archivedPrompt).not.toHaveBeenCalled();
  });

  it("steers the resolved alias-matched ACP compact command mid-turn instead of hardcoded /compact", async () => {
    const startPrompt = vi.fn(() => ({ sessionId: SESSION_ID, turnId: "active-turn-1" }));
    const steerSession = vi.fn(async () => ({ delivery: "currentTurn" as const }));
    const availableCommandsStore = createAcpAvailableCommandsStoreMock([
      {
        backendId: ANTIGRAVITY,
        repositoryPath: toTestRepositoryPath(CWD),
        observedAt: 1000,
        commands: [
          {
            name: "summarize",
            aliases: ["compact"],
            backend: ANTIGRAVITY,
            scope: "session",
            source: "provider",
          },
        ],
      },
    ]);
    const fixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      sessionId: SESSION_ID,
      sessions: [acpSession({ availableCommands: [], status: "active" })],
      acpAvailableCommandsStore: availableCommandsStore,
      overlayStore: createOverlayStoreMock({
        overlays: {
          [`${ANTIGRAVITY}:${SESSION_ID}`]: {
            backend: ANTIGRAVITY,
            threadId: SESSION_ID,
            executionMode: "default",
            model: "gemini-4-neon-high",
            extraLinkedDirectories: [],
          },
        },
      }),
      startPrompt,
      steerSession,
      supportsTurnSteering: true,
    });
    registries.push(fixture.registry);

    await fixture.registry.submitTurn({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "Start long work" }],
    });
    const emitEvent = (event: AgentEvent) =>
      (fixture.registry as unknown as {
        emit(next: AgentEvent): Promise<void>;
      }).emit(event);
    const pendingTurn = fixture.registry.getActiveTurnForThread({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
    });
    if (pendingTurn) {
      await emitEvent({
        backend: ANTIGRAVITY,
        notification: {
          method: "turn/completed",
          params: {
            threadId: SESSION_ID,
            turnId: pendingTurn.turnId,
            turn: { id: pendingTurn.turnId, status: "completed", output: [] },
          },
        },
      });
    }
    await emitEvent({
      backend: ANTIGRAVITY,
      notification: {
        method: "turn/started",
        params: {
          threadId: SESSION_ID,
          turnId: "active-turn-1",
          turn: { id: "active-turn-1", status: "in_progress" },
        },
      },
    });

    const monitor = createRegistryAutoCompactionMonitor({
      registry: fixture.registry,
      resolveSavedRules: () => [],
      log: { info: () => {}, warn: () => {} },
    });
    const published: AgentEvent[] = [];
    const unsubscribe = fixture.registry.onEvent((event) => {
      if (event.notification.method === "thread/autoCompaction/updated") published.push(event);
    });
    fixture.registry.setThreadAutoCompactionReader((backend, threadId) => monitor.readStatus(backend, threadId));
    monitor.start();
    try {
      await fixture.registry.publishLocalEvent({
        backend: ANTIGRAVITY,
        notification: {
          method: "thread/contextWindow/updated",
          params: { threadId: SESSION_ID, usedTokens: 450_000, modelContextWindow: NEON_WINDOW },
        },
      });
      await monitor.idle();

      expect(steerSession).toHaveBeenCalledTimes(1);
      expect(steerSession).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: SESSION_ID,
          text: "/summarize",
        }),
      );
      expect(monitor.stateFor(ANTIGRAVITY, SESSION_ID)).toMatchObject({
        phase: "compacting",
        via: "steer",
      });
      const transcript = await fixture.registry.readThread({
        backend: ANTIGRAVITY, threadId: SESSION_ID, display: { resource: "transcript" },
      });
      expect(transcript.autoCompaction).toEqual(published.at(-1)?.notification.params);
      expect(transcript.autoCompaction).toMatchObject({ phase: "compacting", turnId: "active-turn-1" });
    } finally {
      unsubscribe();
      fixture.registry.setThreadAutoCompactionReader(undefined);
      monitor.dispose();
    }
  });

  it("queues a concurrent submitTurn behind an in-flight ACP startAutoCompaction instead of racing it", async () => {
    let releaseCompact!: () => void;
    const compactStarted = new Promise<void>((resolve) => {
      releaseCompact = resolve;
    });
    let compactInFlight!: () => void;
    const reachedStartPrompt = new Promise<void>((resolve) => {
      compactInFlight = resolve;
    });
    const startPrompt = vi.fn(async (params: { prompt?: string }) => {
      if (params.prompt === "/compact") {
        compactInFlight();
        await compactStarted;
        return { sessionId: SESSION_ID, turnId: "compact-turn-race" };
      }
      return { sessionId: SESSION_ID, turnId: "user-turn-after-compact" };
    });
    const fixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      sessionId: SESSION_ID,
      sessions: [
        acpSession({
          availableCommands: [
            { name: "compact", backend: ANTIGRAVITY, scope: "session", source: "provider" },
          ],
        }),
      ],
      startPrompt: startPrompt as never,
    });
    registries.push(fixture.registry);

    const compactPromise = fixture.registry.startAutoCompaction({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      messageOrigin: AUTO_COMPACTION_ORIGIN,
    });
    await reachedStartPrompt;

    const concurrentSubmit = await fixture.registry.submitTurn({
      backend: ANTIGRAVITY,
      threadId: SESSION_ID,
      input: [{ type: "text", text: "Follow-up while compacting" }],
    });
    expect(concurrentSubmit).toMatchObject({ status: "queued" });

    releaseCompact();
    await expect(compactPromise).resolves.toEqual({
      status: "started",
      turnId: "compact-turn-race",
    });
  });

  it("skips async autoCompactionSupport I/O on fills below threshold or when no rule matches", async () => {
    const availableCommandsStore = createAcpAvailableCommandsStoreMock([]);
    const acpWorktreeRepositoryResolver = vi.fn(async () => undefined);
    const fixture = createKimiAcpRegistry({
      acpBackendId: ANTIGRAVITY,
      sessionId: SESSION_ID,
      sessions: [acpSession({ availableCommands: [] })],
      acpAvailableCommandsStore: availableCommandsStore,
      acpWorktreeRepositoryResolver,
      overlayStore: createOverlayStoreMock({
        overlays: {
          [`${ANTIGRAVITY}:${SESSION_ID}`]: {
            backend: ANTIGRAVITY,
            threadId: SESSION_ID,
            executionMode: "default",
            model: "gemini-4-neon-high",
            extraLinkedDirectories: [],
          },
        },
      }),
    });
    registries.push(fixture.registry);

    const monitor = createRegistryAutoCompactionMonitor({
      registry: fixture.registry,
      resolveSavedRules: () => [],
      log: { info: () => {}, warn: () => {} },
    });
    monitor.start();
    try {
      await fixture.registry.publishLocalEvent({
        backend: ANTIGRAVITY,
        notification: {
          method: "thread/contextWindow/updated",
          params: { threadId: SESSION_ID, usedTokens: 100_000, modelContextWindow: NEON_WINDOW },
        },
      });
      await fixture.registry.publishLocalEvent({
        backend: ANTIGRAVITY,
        notification: {
          method: "turn/completed",
          params: {
            threadId: SESSION_ID,
            turnId: "turn-1",
            turn: { id: "turn-1", status: "completed", output: [] },
          },
        },
      });
      await monitor.idle();

      expect(availableCommandsStore.get).not.toHaveBeenCalled();
      expect(acpWorktreeRepositoryResolver).not.toHaveBeenCalled();
    } finally {
      monitor.dispose();
    }
  });

  it("does not misclassify accepted compactions or strand in-flight phases when support() rejects", async () => {
    const world = fakeRegistry({ canSteer: false });
    world.registry.autoCompactionSupport
      .mockResolvedValueOnce({ canSteer: false, canStart: "yes" } as never)
      .mockRejectedValue(new Error("store closed"));
    const monitor = start(world);
    world.fill(450_000);
    await monitor.idle();
    expect(monitor.stateFor(world.backend, "thread-1")).toMatchObject({
      phase: "compacting",
      via: "start",
      turnId: "turn-compact",
    });
    expect(monitor.stateFor(world.backend, "thread-1")?.refusals).toBeUndefined();
    monitor.dispose();

    const refusedWorld = fakeRegistry({ canSteer: false });
    refusedWorld.registry.autoCompactionSupport
      .mockResolvedValueOnce({ canSteer: false, canStart: "yes" } as never)
      .mockRejectedValue(new Error("store closed"));
    refusedWorld.registry.startAutoCompaction.mockRejectedValueOnce(new Error("provider refused"));
    const refusedMonitor = start(refusedWorld);
    refusedWorld.fill(450_000);
    await refusedMonitor.idle();
    expect(refusedMonitor.stateFor(refusedWorld.backend, "thread-1")).toMatchObject({
      phase: "due",
      refusals: 1,
    });
    refusedMonitor.dispose();
  });

  it("schedules Claude prompt-cache-aware idle compaction 2m before expiry for subscription (58m) and API (3m), and skips if the clock jumped past expiry", async () => {
    const MINUTE = 60_000;
    const claudeRule: DesktopAutoCompactionRule = {
      provider: "claude",
      model: "*",
      enabled: true,
      idleBeforeCacheExpiry: true,
    };

    const runScenario = async (tier: "subscription" | "api", wakeOffsetMs?: number) => {
      let now = 10_000;
      const scheduled = new Map<number, { fireAt: number; callback: () => void }>();
      let nextTimerId = 1;
      const world = fakeRegistry({
        backend: "claude",
        model: "claude-sonnet-5-5",
        canSteer: false,
      });
      const registry: AutoCompactionRegistry = {
        ...world.registry,
        resolveAutoCompactionPromptCacheTier: () => tier,
      };
      const monitor = createRegistryAutoCompactionMonitor({
        registry,
        resolveSavedRules: () => [claudeRule],
        log: { info: vi.fn(), warn: vi.fn() },
        now: () => now,
        setTimer: (callback, ms) => {
          const id = nextTimerId++;
          scheduled.set(id, { fireAt: now + ms, callback });
          return id;
        },
        clearTimer: (timer) => {
          scheduled.delete(timer as number);
        },
      });
      monitor.start();
      try {
        world.turnStarted("turn-1");
        world.fill(110_000, 200_000);
        world.turnCompleted("turn-1");
        await monitor.idle();

        expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();
        expect(scheduled.size).toBe(1);
        const [timerId, pending] = [...scheduled.entries()][0]!;
        const expectedDelay = tier === "subscription" ? 58 * MINUTE : 3 * MINUTE;
        expect(pending.fireAt).toBe(10_000 + expectedDelay);

        now = wakeOffsetMs !== undefined ? 10_000 + wakeOffsetMs : pending.fireAt;
        scheduled.delete(timerId);
        pending.callback();
        await monitor.idle();
        return {
          startCalls: world.registry.startAutoCompaction.mock.calls.length,
          state: monitor.stateFor("claude", "thread-1"),
        };
      } finally {
        monitor.dispose();
      }
    };

    // Subscription: fires at 58m while warm.
    const sub = await runScenario("subscription");
    expect(sub.startCalls).toBe(1);
    expect(sub.state).toMatchObject({ phase: "compacting", reason: "idle-cache-expiry" });

    // API: fires at 3m while warm.
    const api = await runScenario("api");
    expect(api.startCalls).toBe(1);
    expect(api.state).toMatchObject({ phase: "compacting", reason: "idle-cache-expiry" });

    // Sleep past 60m expiry: timer wakes up late, cache is already cold -> skip compaction.
    const slept = await runScenario("subscription", 65 * MINUTE);
    expect(slept.startCalls).toBe(0);
    expect(slept.state).toMatchObject({ phase: "armed" });
    expect(slept.state?.lastActivityAt).toBeUndefined();
  });

  // Counterexample F1: blocked / busy-without-ready idle ticks back off instead of spinning at 0ms.
  it("backs off blocked or busy idle compaction retries by AUTO_COMPACTION_IDLE_RETRY_MS and stops before expiry", async () => {
    let now = 0;
    const scheduled = new Map<number, { fireAt: number; delayMs: number; callback: () => void }>();
    let nextTimerId = 1;
    const world = fakeRegistry({
      backend: "claude",
      model: "claude-sonnet-5-5",
      canSteer: false,
    });
    // Return busy without a readiness promise (e.g. a hold lock).
    world.registry.startAutoCompaction.mockResolvedValue({ status: "busy" });
    const rules: readonly DesktopAutoCompactionRule[] = [
      { provider: "claude", model: "*", enabled: true, idleBeforeCacheExpiry: true },
    ];
    const monitor = createRegistryAutoCompactionMonitor({
      registry: { ...world.registry, resolveAutoCompactionPromptCacheTier: () => "api" },
      resolveSavedRules: () => rules,
      log: { info: vi.fn(), warn: vi.fn() },
      now: () => now,
      setTimer: (callback, ms) => {
        const id = nextTimerId++;
        scheduled.set(id, { fireAt: now + ms, delayMs: ms, callback });
        return id;
      },
      clearTimer: (timer) => {
        scheduled.delete(timer as number);
      },
    });
    monitor.start();
    try {
      world.turnStarted("turn-1");
      world.fill(100_000, 200_000);
      world.turnCompleted("turn-1");
      await monitor.idle();

      // Drain every scheduled timer across the 2-minute warm window (3m..5m).
      let ticks = 0;
      const retryDelays: number[] = [];
      while (scheduled.size > 0) {
        const [[id, next]] = [...scheduled.entries()].sort((a, b) => a[1].fireAt - b[1].fireAt);
        scheduled.delete(id);
        now = next.fireAt;
        if (ticks > 0) retryDelays.push(next.delayMs);
        ticks += 1;
        next.callback();
        await monitor.idle();
        if (ticks > 20) throw new Error("idle compaction spun without backoff");
      }
      // Every retry waited the full backoff (never 0ms) and stopped before 5m expiry.
      expect(retryDelays.length).toBeGreaterThan(0);
      expect(retryDelays.every((delay) => delay === AUTO_COMPACTION_IDLE_RETRY_MS)).toBe(true);
      expect(world.registry.startAutoCompaction.mock.calls.length).toBeLessThanOrEqual(8);
    } finally {
      monitor.dispose();
    }
  });

  // Scaling bound F7: Claude-only idle rule performs zero model lookups or allocations on unrelated Codex turns.
  it("does not allocate entries or read thread models for unrelated Codex turns when only Claude enables idle compaction", async () => {
    const world = fakeRegistry({ backend: "codex", model: "gpt-5", canSteer: false });
    const rules: readonly DesktopAutoCompactionRule[] = [
      { provider: "claude", model: "*", enabled: true, idleBeforeCacheExpiry: true },
    ];
    const monitor = createRegistryAutoCompactionMonitor({
      registry: { ...world.registry, resolveAutoCompactionPromptCacheTier: () => undefined },
      resolveSavedRules: () => rules,
      log: { info: vi.fn(), warn: vi.fn() },
    });
    monitor.start();
    try {
      for (let index = 0; index < 100; index += 1) {
        world.emit({
          method: "turn/completed",
          params: {
            threadId: `codex-thread-${index}`,
            turnId: `turn-${index}`,
            turn: { id: `turn-${index}`, status: "completed" },
          },
        } as AgentEvent["notification"]);
      }
      await monitor.idle();
      expect(world.registry.resolveAutoCompactionModel).not.toHaveBeenCalled();
      expect(monitor.stateFor("codex", "codex-thread-0")).toBeUndefined();
      expect(monitor.stateFor("codex", "codex-thread-99")).toBeUndefined();
    } finally {
      monitor.dispose();
    }
  });

  // Counterexample (review P1): Claude emits thread/compacted before /compact's own turn/completed;
  // completing the compaction turn must not re-arm another idle timer on the untouched thread.
  it("does not re-arm idle compaction when Claude emits thread/compacted before the compaction turn ends", async () => {
    let now = 0;
    const scheduled = new Map<number, { fireAt: number; callback: () => void }>();
    let nextTimerId = 1;
    const world = fakeRegistry({
      backend: "claude",
      model: "claude-sonnet-5-5",
      canSteer: false,
    });
    const rules: readonly DesktopAutoCompactionRule[] = [
      { provider: "claude", model: "*", enabled: true, idleBeforeCacheExpiry: true },
    ];
    const monitor = createRegistryAutoCompactionMonitor({
      registry: { ...world.registry, resolveAutoCompactionPromptCacheTier: () => "api" },
      resolveSavedRules: () => rules,
      log: { info: vi.fn(), warn: vi.fn() },
      now: () => now,
      setTimer: (callback, ms) => {
        const id = nextTimerId++;
        scheduled.set(id, { fireAt: now + ms, callback });
        return id;
      },
      clearTimer: (timer) => {
        scheduled.delete(timer as number);
      },
    });
    monitor.start();
    try {
      world.turnStarted("turn-1");
      world.fill(100_000, 200_000);
      world.turnCompleted("turn-1");
      await monitor.idle();

      // Fire the scheduled 3-minute warm pre-expiry timer.
      expect(scheduled.size).toBe(1);
      const [[id, firstTimer]] = [...scheduled.entries()];
      scheduled.delete(id);
      now = firstTimer.fireAt;
      firstTimer.callback();
      await monitor.idle();
      expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);

      // Claude's /compact turn emits thread/compacted before turn/completed without updating fill.
      now += 2_000;
      world.emit({ method: "thread/compacted", params: { threadId: "t1" } } as AgentEvent["notification"]);
      await monitor.idle();
      now += 1_000;
      world.turnCompleted("compact-1");
      await monitor.idle();

      // Must NOT re-arm lastActivityAt or schedule a second idle compaction timer.
      expect(monitor.stateFor("claude", "t1")?.lastActivityAt).toBeUndefined();
      expect(scheduled.size).toBe(0);
    } finally {
      monitor.dispose();
    }
  });

  it("compacts Codex between turns only when a saved rule requests it", async () => {
    const world = fakeRegistry({
      backend: "codex",
      model: "gpt-6.2-sol",
      canSteer: false,
    });
    const monitor = start(world, [
      { provider: "codex", model: "gpt-*", enabled: true, contextWindowTokens: 500_000 },
    ]);
    onTestFinished(() => monitor.dispose());

    world.turnStarted("turn-1");
    world.emit({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        model: "gpt-6.2-sol",
        tokenUsage: {
          last: { totalTokens: 450_000 },
          modelContextWindow: 1_000_000,
        },
      },
    } as AgentEvent["notification"]);
    await monitor.idle();
    // Codex waits until turn completion to compact.
    expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();
    expect(monitor.stateFor("codex", "thread-1")?.phase).toBe("due");

    world.turnCompleted("turn-1");
    await monitor.idle();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    expect(monitor.stateFor("codex", "thread-1")).toMatchObject({
      phase: "compacting",
      reason: "threshold",
      dispatchedAtTokens: 450_000,
    });
  });

  it.each([true, false])("rechecks the idle rule when the model first resolves at turn end (retained=%s)", async (retained) => {
    const world = fakeRegistry();
    world.registry.resolveAutoCompactionModel.mockResolvedValueOnce(undefined);
    let rules = [proactiveGemini];
    let now = 5_000;
    const timers: Array<() => void> = [];
    const monitor = createRegistryAutoCompactionMonitor({
      registry: world.registry,
      resolveSavedRules: () => rules,
      log: { info: vi.fn(), warn: vi.fn() },
      now: () => now,
      setTimer: (callback) => timers.push(callback),
      clearTimer: () => undefined,
    });
    monitor.start();
    onTestFinished(() => monitor.dispose());
    world.turnStarted("work");
    world.fill(180_000);
    await monitor.idle();
    world.turnCompleted("work");
    await monitor.idle();
    expect(timers).toHaveLength(1);
    expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();

    // A settings change during publication must still veto the idle request.
    if (!retained) world.registry.publishLocalEvent.mockImplementationOnce(async () => { rules = []; });
    now += 3 * 60_000;
    timers[0]!();
    await monitor.idle();
    expect(rules).toHaveLength(retained ? 1 : 0);
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(retained ? 1 : 0);
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe(retained ? "compacting" : "armed");
  });

  it("schedules opted-in Antigravity Gemini idle compaction at 3m before the 5m prompt-cache cliff when >= 150k tokens", async () => {
    const MINUTE = 60_000;
    let now = 5_000;
    const scheduled = new Map<number, { fireAt: number; callback: () => void }>();
    let nextTimerId = 1;
    const world = fakeRegistry({
      backend: "acp:antigravity",
      model: "gemini-4-neon-high",
      canSteer: true,
      reportsFillOnNextTurn: true,
    });
    const monitor = createRegistryAutoCompactionMonitor({
      registry: world.registry,
      resolveSavedRules: () => [proactiveGemini],
      log: { info: vi.fn(), warn: vi.fn() },
      now: () => now,
      setTimer: (callback, ms) => {
        const id = nextTimerId++;
        scheduled.set(id, { fireAt: now + ms, callback });
        return id;
      },
      clearTimer: (timer) => {
        scheduled.delete(timer as number);
      },
    });
    monitor.start();
    onTestFinished(() => monitor.dispose());

    // Below 150k -> no idle timer scheduled.
    world.turnStarted("turn-small");
    world.fill(100_000, NEON_WINDOW);
    world.turnCompleted("turn-small");
    await monitor.idle();
    expect(scheduled.size).toBe(0);

    // At 180k -> schedules warm compaction at +3m (2m before 5m Gemini TTL cliff).
    world.turnStarted("turn-large");
    world.fill(180_000, NEON_WINDOW);
    world.turnCompleted("turn-large");
    await monitor.idle();
    expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();
    expect(scheduled.size).toBe(1);
    const [[timerId, pending]] = [...scheduled.entries()];
    expect(pending.fireAt).toBe(now + 3 * MINUTE);

    now = pending.fireAt;
    scheduled.delete(timerId);
    pending.callback();
    await monitor.idle();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    expect(monitor.stateFor("acp:antigravity", "thread-1")).toMatchObject({
      phase: "compacting",
      reason: "idle-cache-expiry",
      dispatchedAtTokens: 180_000,
    });
  });

  it("compacts while warm on turn completion after notePendingWait when context is >= preSleepTriggerTokens", async () => {
    const world = fakeRegistry({
      backend: "acp:antigravity",
      model: "gemini-4-neon-high",
      canSteer: true,
      reportsFillOnNextTurn: true,
    });
    const monitor = start(world, [proactiveGemini]);
    onTestFinished(() => monitor.dispose());

    // Register a wait while fill is 180k (above 150k pre-sleep trigger, below 409.6k threshold).
    world.turnStarted("turn-coord");
    world.fill(180_000, NEON_WINDOW);
    await monitor.idle();
    monitor.notePendingWait({ backend: "acp:antigravity", threadId: "thread-1" });
    await monitor.idle();
    // Never steers mid-turn.
    expect(world.registry.steerTurn).not.toHaveBeenCalled();
    expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();

    // Ending the turn compacts immediately while the prompt cache is hot.
    world.turnCompleted("turn-coord");
    await monitor.idle();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    expect(monitor.stateFor("acp:antigravity", "thread-1")).toMatchObject({
      phase: "compacting",
      reason: "pre-sleep",
      dispatchedAtTokens: 180_000,
    });

    // Compaction turn ends -> cleanly re-arms without verifying/no-shrink hold.
    world.turnCompleted("turn-compact");
    await monitor.idle();
    expect(monitor.stateFor("acp:antigravity", "thread-1")?.phase).toBe("armed");

    // Small context (80k < 150k) registering a wait does not trigger pre-sleep compaction.
    world.turnStarted("turn-small");
    world.fill(80_000, NEON_WINDOW);
    await monitor.idle();
    monitor.notePendingWait({ backend: "acp:antigravity", threadId: "thread-1" });
    await monitor.idle();
    world.turnCompleted("turn-small");
    await monitor.idle();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
  });

  it("does not double-compact a deferred-fill thread when notePendingWait arrives after idle-cache-expiry compaction completes", async () => {
    const MINUTE = 60_000;
    let now = 0;
    const scheduled = new Map<number, { fireAt: number; callback: () => void }>();
    let nextTimerId = 1;
    const world = fakeRegistry({
      backend: "acp:antigravity",
      model: "gemini-4-neon-high",
      canSteer: true,
      reportsFillOnNextTurn: true,
    });
    const monitor = createRegistryAutoCompactionMonitor({
      registry: world.registry,
      resolveSavedRules: () => [proactiveGemini],
      log: { info: vi.fn(), warn: vi.fn() },
      now: () => now,
      setTimer: (callback, ms) => {
        const id = nextTimerId++;
        scheduled.set(id, { fireAt: now + ms, callback });
        return id;
      },
      clearTimer: (timer) => {
        scheduled.delete(timer as number);
      },
    });
    monitor.start();
    onTestFinished(() => monitor.dispose());

    // 13:14:00: Normal turn ends at 154,176 tokens.
    world.turnStarted("turn-1");
    world.fill(154_176, NEON_WINDOW);
    world.turnCompleted("turn-1");
    await monitor.idle();
    expect(scheduled.size).toBe(1);

    // 13:17:15: Idle cache-expiry compaction #1 fires and completes cleanly at 13:17:44.
    const [[timerId, pending]] = [...scheduled.entries()];
    scheduled.delete(timerId);
    now = pending.fireAt + 15_000;
    pending.callback();
    await monitor.idle();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    now += 29_000;
    world.turnCompleted("turn-compact");
    await monitor.idle();
    expect(monitor.stateFor("acp:antigravity", "thread-1")?.phase).toBe("armed");
    expect(monitor.stateFor("acp:antigravity", "thread-1")?.lastFill).toBeUndefined();
    expect(monitor.stateFor("acp:antigravity", "thread-1")?.lastActivityAt).toBeUndefined();

    // 14:00:37 (43 minutes later): out-of-band merge build watch calls notePendingWait -> must NOT compact a second time.
    now += 43 * MINUTE;
    world.registry.autoCompactionSupport.mockClear();
    monitor.notePendingWait({ backend: "acp:antigravity", threadId: "thread-1" });
    await monitor.idle();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    expect(world.registry.autoCompactionSupport).not.toHaveBeenCalled();
  });

  it("compacts an idle thread on notePendingWait only while inside its warm prompt-cache window, never when cold", async () => {
    const MINUTE = 60_000;
    let now = 10_000;
    const world = fakeRegistry({
      backend: "codex",
      model: "gpt-6.2-sol",
      canSteer: false,
    });
    const monitor = createRegistryAutoCompactionMonitor({
      registry: world.registry,
      resolveSavedRules: () => [{
        provider: "codex", model: "gpt-6*", enabled: true, contextWindowTokens: 250_000, preSleepMinTokens: 150_000,
      }],
      log: { info: vi.fn(), warn: vi.fn() },
      now: () => now,
    });
    monitor.start();
    onTestFinished(() => monitor.dispose());

    // Thread finishes a turn with 195k tokens at t=10s.
    world.turnStarted("turn-1");
    world.emit({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        model: "gpt-6.2-sol",
        tokenUsage: { last: { totalTokens: 195_000 }, modelContextWindow: 1_000_000 },
      },
    } as AgentEvent["notification"]);
    world.turnCompleted("turn-1");
    await monitor.idle();

    // 43 minutes later (cold cache): notePendingWait must NOT compact or probe support().
    now += 43 * MINUTE;
    world.registry.autoCompactionSupport.mockClear();
    monitor.notePendingWait({ backend: "codex", threadId: "thread-1" });
    await monitor.idle();
    expect(world.registry.startAutoCompaction).not.toHaveBeenCalled();
    expect(world.registry.autoCompactionSupport).not.toHaveBeenCalled();

    // New turn finishes cleanly -> 30 seconds later (warm cache): notePendingWait DOES compact while warm!
    world.turnStarted("turn-2");
    world.emit({
      method: "thread/tokenUsage/updated",
      params: {
        threadId: "thread-1",
        model: "gpt-6.2-sol",
        tokenUsage: { last: { totalTokens: 195_000 }, modelContextWindow: 1_000_000 },
      },
    } as AgentEvent["notification"]);
    world.turnCompleted("turn-2");
    await monitor.idle();
    now += 30_000;
    monitor.notePendingWait({ backend: "codex", threadId: "thread-1" });
    await monitor.idle();
    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    expect(monitor.stateFor("codex", "thread-1")).toMatchObject({
      phase: "compacting",
      reason: "pre-sleep",
    });
  });

  it("still schedules the idle cache-expiry timer when turn/completed is delivered before activeTurnId clears", async () => {
    const MINUTE = 60_000;
    const now = 5_000;
    const scheduled = new Map<number, { fireAt: number; callback: () => void }>();
    let nextTimerId = 1;
    const world = fakeRegistry({
      backend: "acp:antigravity",
      model: "gemini-4-neon-high",
      canSteer: false,
      reportsFillOnNextTurn: true,
    });
    const monitor = createRegistryAutoCompactionMonitor({
      registry: world.registry,
      resolveSavedRules: () => [proactiveGemini],
      log: { info: vi.fn(), warn: vi.fn() },
      now: () => now,
      setTimer: (callback, ms) => {
        const id = nextTimerId++;
        scheduled.set(id, { fireAt: now + ms, callback });
        return id;
      },
      clearTimer: (timer) => {
        scheduled.delete(timer as number);
      },
    });
    monitor.start();
    onTestFinished(() => monitor.dispose());

    world.turnStarted("turn-race");
    world.fill(180_000, NEON_WINDOW);
    await monitor.idle();

    // Deliver turn/completed while activeTurnId STILL reports "turn-race".
    world.emit({
      method: "turn/completed",
      params: { threadId: "thread-1", turnId: "turn-race", turn: { id: "turn-race", status: "completed" } },
    } as AgentEvent["notification"]);
    await monitor.idle();
    world.setActiveTurn(undefined);

    expect(scheduled.size).toBe(1);
    const [[, pending]] = [...scheduled.entries()];
    expect(pending.fireAt).toBe(now + 3 * MINUTE);
  });

  it("clears startReadiness without wedging the thread when a busy readiness promise rejects", async () => {
    const world = fakeRegistry({ canSteer: false });
    const rejected = Promise.reject(new Error("session transfer aborted"));
    rejected.catch(() => undefined);
    world.registry.startAutoCompaction
      .mockResolvedValueOnce({ status: "busy", ready: rejected })
      .mockResolvedValueOnce({ status: "started", turnId: "turn-compact-2" });
    const monitor = start(world);
    onTestFinished(() => monitor.dispose());

    world.fill(450_000);
    await monitor.idle();
    await Promise.resolve();
    await monitor.idle();

    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(2);
    expect(monitor.stateFor(world.backend, "thread-1")?.phase).toBe("compacting");
  });

  it("still arms pre-sleep compaction when a running turn finishes before queued notePendingWait work executes", async () => {
    const modelGate = Promise.withResolvers<string | undefined>();
    const world = fakeRegistry({
      backend: "acp:antigravity",
      model: "gemini-4-neon-high",
      canSteer: true,
      reportsFillOnNextTurn: true,
    });
    world.registry.resolveAutoCompactionModel.mockImplementationOnce(() => modelGate.promise);
    const monitor = start(world, [proactiveGemini]);
    onTestFinished(() => monitor.dispose());

    // Start turn and enqueue fill (blocked on model lookup), then register wait while turn is running.
    world.turnStarted("turn-fast");
    world.fill(180_000, NEON_WINDOW);
    monitor.notePendingWait({ backend: "acp:antigravity", threadId: "thread-1" });
    // Turn completes on the host BEFORE notePendingWait's queued work runs; turn/completed queues behind it.
    world.turnCompleted("turn-fast");
    modelGate.resolve("gemini-4-neon-high");
    await monitor.idle();

    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    expect(monitor.stateFor("acp:antigravity", "thread-1")).toMatchObject({
      phase: "compacting",
      reason: "pre-sleep",
    });
  });

  it("still arms pre-sleep compaction when activeTurnId clears while notePendingWait awaits resolveThreadModel", async () => {
    const waitModelGate = Promise.withResolvers<string | undefined>();
    const world = fakeRegistry({
      backend: "acp:antigravity",
      model: "gemini-4-neon-high",
      canSteer: true,
      reportsFillOnNextTurn: true,
    });
    // First fill resolves model as undefined so notePendingWait must await resolveAutoCompactionModel.
    world.registry.resolveAutoCompactionModel
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => waitModelGate.promise);
    const monitor = start(world, [proactiveGemini]);
    onTestFinished(() => monitor.dispose());

    world.turnStarted("turn-await");
    world.fill(180_000, NEON_WINDOW);
    await monitor.idle();

    monitor.notePendingWait({ backend: "acp:antigravity", threadId: "thread-1" });
    await vi.waitFor(() => expect(world.registry.resolveAutoCompactionModel).toHaveBeenCalledTimes(2));

    // Turn finishes while notePendingWait is awaiting resolveThreadModel.
    world.turnCompleted("turn-await");
    waitModelGate.resolve("gemini-4-neon-high");
    await monitor.idle();

    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    expect(monitor.stateFor("acp:antigravity", "thread-1")).toMatchObject({
      phase: "compacting",
      reason: "pre-sleep",
    });
  });

  it("does not let a prior unnamed turn-end poison notePendingWait on a subsequent pending-id turn", async () => {
    const modelGate = Promise.withResolvers<string | undefined>();
    let now = 10_000;
    const world = fakeRegistry({
      backend: "claude",
      model: "claude-sonnet-5-5",
      canSteer: false,
    });
    const monitor = createRegistryAutoCompactionMonitor({
      registry: world.registry,
      resolveSavedRules: () => [{
        provider: "claude",
        model: "*",
        enabled: true,
        idleBeforeCacheExpiry: true,
        idleCacheTtlMinutes: 5,
        idleMinTokens: 150_000,
        preSleepMinTokens: 150_000,
      }],
      log: { info: vi.fn(), warn: vi.fn() },
      now: () => now,
    });
    monitor.start();
    onTestFinished(() => monitor.dispose());

    // Turn 1 ends with no turnId, leaving lastEndedTurnId === "*".
    world.turnStarted("turn-1");
    world.fill(100_000, 200_000);
    await monitor.idle();
    world.setActiveTurn(undefined);
    world.emit({ method: "turn/completed", params: { threadId: "thread-1" } } as AgentEvent["notification"]);
    await monitor.idle();

    // Advance well past the warm window so an erroneous idle fallback cannot mask a dropped running wait.
    now += 10 * 60_000;

    // Turn 2 starts with a pending: turnId while a fill is queued behind model lookup.
    world.registry.resolveAutoCompactionModel.mockImplementationOnce(() => modelGate.promise);
    world.setActiveTurn("pending:turn-2");
    world.emit({ method: "turn/started", params: { threadId: "thread-1", turnId: "pending:turn-2" } } as AgentEvent["notification"]);
    world.fill(155_000, 200_000);

    // Wait registered during Turn 2, then Turn 2 completes before queued work drains.
    monitor.notePendingWait({ backend: "claude", threadId: "thread-1" });
    world.turnCompleted("pending:turn-2");
    modelGate.resolve("claude-sonnet-5-5");
    await monitor.idle();

    expect(world.registry.startAutoCompaction).toHaveBeenCalledTimes(1);
    expect(monitor.stateFor("claude", "thread-1")).toMatchObject({
      phase: "compacting",
      reason: "pre-sleep",
    });
  });
});
