import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_PRE_SLEEP_WARM_CACHE_WINDOW_MS,
  effectiveAutoCompactionRules,
  resolveAutoCompactionThreshold,
  resolvePreSleepWarmWindowMs,
  type ClaudePromptCacheTier,
  type DesktopAutoCompactionRule,
} from "@pwragent/shared/auto-compaction";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { ThreadAutoCompactionMonitor } from "../app-server/thread-auto-compaction-monitor";

type Command =
  | { kind: "turn-started"; pendingId?: boolean }
  | { kind: "fill"; tokens: number }
  | { kind: "wait-registered" }
  | { kind: "wait-and-end-turn"; outcome: "completed" | "failed" | "cancelled"; activeClearsFirst: boolean; omitTurnId: boolean }
  | { kind: "compaction-observed" }
  | { kind: "turn-ended"; outcome: "completed" | "failed" | "cancelled"; activeStillVisible?: boolean; omitTurnId?: boolean }
  | { kind: "advance-clock"; ms: number }
  | { kind: "set-start-mode"; mode: "started" | "busy" | "busy-ready-rejects" | "refuse" }
  | { kind: "set-rule-enabled"; enabled: boolean }
  | { kind: "restart-monitor" };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.record({ kind: fc.constant("turn-started" as const), pendingId: fc.boolean() }),
  fc.record({
    kind: fc.constant("fill" as const),
    tokens: fc.constantFrom(40_000, 140_000, 179_000, 195_000, 230_000, 370_000, 408_000, 420_000),
  }),
  fc.constant({ kind: "wait-registered" as const }),
  fc.record({
    kind: fc.constant("wait-and-end-turn" as const),
    outcome: fc.constantFrom<"completed" | "failed" | "cancelled">("completed", "failed", "cancelled"),
    activeClearsFirst: fc.boolean(),
    omitTurnId: fc.boolean(),
  }),
  fc.constant({ kind: "compaction-observed" as const }),
  fc.record({
    kind: fc.constant("turn-ended" as const),
    outcome: fc.constantFrom<"completed" | "failed" | "cancelled">("completed", "failed", "cancelled"),
    activeStillVisible: fc.boolean(),
    omitTurnId: fc.boolean(),
  }),
  fc.record({
    kind: fc.constant("advance-clock" as const),
    ms: fc.constantFrom(-30_000, 30_000, 120_000, 180_000, 300_000, 2_600_000),
  }),
  fc.record({
    kind: fc.constant("set-start-mode" as const),
    mode: fc.constantFrom<"started" | "busy" | "busy-ready-rejects" | "refuse">("started", "busy", "busy-ready-rejects", "refuse"),
  }),
  fc.record({
    kind: fc.constant("set-rule-enabled" as const),
    enabled: fc.boolean(),
  }),
  fc.constant({ kind: "restart-monitor" as const }),
);

type Scenario = {
  backend: "codex" | "acp:antigravity" | "claude";
  claudeTier?: ClaudePromptCacheTier;
  commands: Command[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  backend: fc.constantFrom<"codex" | "acp:antigravity" | "claude">("codex", "acp:antigravity", "claude"),
  claudeTier: fc.constantFrom<ClaudePromptCacheTier>("api", "subscription"),
  commands: fc.array(commandArb, { minLength: 2, maxLength: 24, size: "max" }),
});

async function replayPreSleepScenario(scenario: Scenario): Promise<void> {
  const threadId = "mbt-thread-1";
  const backend: AppServerBackendKind = scenario.backend;
  const claudeTier: ClaudePromptCacheTier = scenario.claudeTier ?? "api";
  const model = backend === "codex"
    ? "gpt-6.2-sol"
    : backend === "claude"
      ? "claude-sonnet-5-5"
      : "gemini-4-neon";
  const windowTokens = backend === "claude" ? 200_000 : 1_000_000;
  let now = 100_000;
  let activeTurnId: string | undefined;
  let turnSeq = 0;
  let startMode: "started" | "busy" | "busy-ready-rejects" | "refuse" = "started";
  let ruleEnabled = true;
  let listener: ((event: AgentEvent) => void | Promise<void>) | undefined;
  const timers = new Map<number, { fireAt: number; callback: () => void }>();
  let nextTimerId = 1;
  let steerCalls = 0;
  let supportCalls = 0;
  let tierCalls = 0;
  const startCalls: { at: number; reason?: string }[] = [];

  // These scenarios exercise the two independent proactive opt-ins.
  const rules = (): readonly DesktopAutoCompactionRule[] => [{
    provider: backend,
    model: backend === "codex" ? "gpt-6*" : backend === "claude" ? "*" : "gemini-*",
    enabled: ruleEnabled,
    contextWindowTokens: backend === "codex" ? 250_000 : backend === "claude" ? 200_000 : 512_000,
    preSleepMinTokens: 150_000,
    idleBeforeCacheExpiry: backend !== "codex",
    idleMinTokens: 150_000,
  }];

  const makeMonitor = () => new ThreadAutoCompactionMonitor({
    onEvent: (cb) => {
      listener = cb;
      return () => { listener = undefined; };
    },
    resolveSavedRules: rules,
    resolveThreadModel: async () => model,
    resolvePromptCacheTier: async () => {
      tierCalls += 1;
      return backend === "claude" ? claudeTier : undefined;
    },
    activeTurnId: () => activeTurnId,
    support: () => {
      supportCalls += 1;
      return {
        canSteer: backend === "codex",
        canStart: "yes",
        reportsFillOnNextTurn: backend === "acp:antigravity",
      };
    },
    steerCompact: async () => {
      steerCalls += 1;
      return "steered";
    },
    startCompact: async () => {
      startCalls.push({ at: now, reason: monitor.stateFor(backend, threadId)?.reason });
      if (startMode === "refuse") throw new Error("refused");
      if (startMode === "busy") return { status: "busy" };
      if (startMode === "busy-ready-rejects") {
        return { status: "busy", ready: Promise.reject(new Error("transfer aborted")) };
      }
      const compactTurn = `compact-${++turnSeq}`;
      activeTurnId = compactTurn;
      return { status: "started", turnId: compactTurn };
    },
    startContinuation: async () => undefined,
    publish: async () => undefined,
    log: { info: () => undefined, warn: () => undefined },
    now: () => now,
    setTimer: (callback, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fireAt: now + ms, callback });
      return id;
    },
    clearTimer: (timer) => {
      timers.delete(timer as number);
    },
  });

  let monitor = makeMonitor();
  monitor.start();
  const emit = async (notification: AgentEvent["notification"]) => {
    await listener?.({ backend, notification } as AgentEvent);
    await monitor.idle();
  };

  async function fireDueTimers(): Promise<void> {
    for (let guard = 0; guard < 16; guard += 1) {
      const due = [...timers.entries()]
        .filter(([, entry]) => entry.fireAt <= now)
        .sort((a, b) => a[1].fireAt - b[1].fireAt);
      if (!due.length) break;
      const [id, entry] = due[0]!;
      timers.delete(id);
      entry.callback();
      await monitor.idle();
    }
  }

  try {
    let sawThresholdExceed = false;
    const thresholdTrigger = backend === "codex"
      ? 200_000
      : backend === "claude"
        ? 160_000
        : 409_600;
    let lastFill: number | undefined;
    let waitPendingInTurn = false;
    let awaitingFreshFill = false;

    for (const cmd of scenario.commands) {
      switch (cmd.kind) {
        case "turn-started": {
          if (activeTurnId) continue;
          activeTurnId = cmd.pendingId && backend !== "acp:antigravity"
            ? `pending:turn-${++turnSeq}`
            : `turn-${++turnSeq}`;
          waitPendingInTurn = false;
          await emit({ method: "turn/started", params: { threadId, turnId: activeTurnId, turn: { id: activeTurnId } } });
          break;
        }
        case "fill": {
          const inCompactionTurn = activeTurnId?.startsWith("compact-") === true;
          if (!(backend === "acp:antigravity" && inCompactionTurn)) {
            lastFill = cmd.tokens;
            awaitingFreshFill = false;
          }
          if (ruleEnabled && cmd.tokens >= thresholdTrigger) sawThresholdExceed = true;
          if (backend === "codex") {
            await emit({
              method: "thread/tokenUsage/updated",
              params: {
                threadId,
                model,
                tokenUsage: {
                  modelContextWindow: windowTokens,
                  last: { totalTokens: cmd.tokens },
                },
              },
            });
          } else {
            await emit({
              method: "thread/contextWindow/updated",
              params: {
                threadId,
                usedTokens: cmd.tokens,
                modelContextWindow: windowTokens,
              },
            });
          }
          break;
        }
        case "wait-registered": {
          const beforeStarts = startCalls.length;
          const beforeSupport = supportCalls;
          const beforeState = monitor.stateFor(backend, threadId);
          if (activeTurnId && !activeTurnId.startsWith("compact-")) waitPendingInTurn = true;
          monitor.notePendingWait({ backend, threadId });
          await monitor.idle();
          const newPreSleepStarts = startCalls.slice(beforeStarts).filter((call) => call.reason === "pre-sleep");
          if (newPreSleepStarts.length > 0) {
            expect(activeTurnId === undefined || activeTurnId.startsWith("compact-")).toBe(true);
            expect(awaitingFreshFill, "idle wait-registered must never compact using stale pre-compaction fill").toBe(false);
            expect(beforeState?.lastActivityAt, "idle wait-registered must require lastActivityAt").toBeDefined();
            const warmWindow = resolvePreSleepWarmWindowMs({
              rules: effectiveAutoCompactionRules(rules()),
              backend,
              model,
              promptCacheTier: backend === "claude" ? claudeTier : undefined,
            }) ?? DEFAULT_PRE_SLEEP_WARM_CACHE_WINDOW_MS;
            expect(now).toBeGreaterThanOrEqual(beforeState!.lastActivityAt!);
            expect(now - beforeState!.lastActivityAt!).toBeLessThan(warmWindow);
          }
          if (
            !activeTurnId
            && beforeState?.phase === "armed"
            && (beforeState.lastActivityAt === undefined || beforeState.lastFill === undefined)
          ) {
            expect(supportCalls, "cold/unanchored idle notePendingWait must skip support() I/O").toBe(beforeSupport);
          }
          break;
        }
        case "wait-and-end-turn": {
          if (!activeTurnId) continue;
          const endedId = activeTurnId;
          const wasCompactionTurn = endedId.startsWith("compact-");
          const beforeState = monitor.stateFor(backend, threadId);
          const beforeStarts = startCalls.length;
          if (!wasCompactionTurn) waitPendingInTurn = true;
          // Queue wait-registered while turn is active, then finish the turn BEFORE monitor.idle() drains!
          monitor.notePendingWait({ backend, threadId });
          if (cmd.activeClearsFirst) {
            activeTurnId = undefined;
          }
          const method = cmd.outcome === "completed"
            ? "turn/completed"
            : cmd.outcome === "failed"
              ? "turn/failed"
              : "turn/cancelled";
          await listener?.({
            backend,
            notification: {
              method,
              params: { threadId, ...(!cmd.omitTurnId ? { turnId: endedId } : {}) },
            },
          } as AgentEvent);
          if (!cmd.activeClearsFirst && activeTurnId === endedId) {
            activeTurnId = undefined;
          }
          await monitor.idle();

          if (wasCompactionTurn && cmd.outcome === "completed" && backend === "acp:antigravity") {
            lastFill = undefined;
            awaitingFreshFill = true;
          }
          if (wasCompactionTurn) {
            expect(
              monitor.stateFor(backend, threadId)?.lastActivityAt,
              "compaction turn end must never arm lastActivityAt",
            ).toBeUndefined();
            if (cmd.outcome === "completed" && backend === "acp:antigravity") {
              expect(
                monitor.stateFor(backend, threadId)?.lastFill,
                "deferred-fill compaction turn end must not keep stale pre-compaction fill",
              ).toBeUndefined();
            }
          }
          const resolvedThreshold = resolveAutoCompactionThreshold({
            rules: effectiveAutoCompactionRules(rules()),
            backend,
            model,
            reportedContextWindow: windowTokens,
          });
          const preSleepTrigger = resolvedThreshold?.preSleepTriggerTokens;
          if (
            !wasCompactionTurn
            && cmd.outcome === "completed"
            && ruleEnabled
            && waitPendingInTurn
            && beforeState?.phase === "armed"
            && beforeState.ignoreTurnEndId === undefined
            && lastFill !== undefined
            && !awaitingFreshFill
            && preSleepTrigger !== undefined
            && lastFill < thresholdTrigger
          ) {
            if (lastFill >= preSleepTrigger) {
              expect(
                startCalls.length,
                `concurrent wait-and-end-turn must still fire pre-sleep (lastFill=${lastFill}, preSleepTrigger=${preSleepTrigger})`,
              ).toBeGreaterThan(beforeStarts);
            } else {
              expect(startCalls.length).toBe(beforeStarts);
            }
          }
          if (awaitingFreshFill && startCalls.length > beforeStarts) {
            throw new Error("wait-and-end-turn started compaction while awaiting fresh post-compaction fill");
          }
          waitPendingInTurn = false;
          break;
        }
        case "compaction-observed": {
          await emit({ method: "thread/compacted", params: { threadId } });
          lastFill = undefined;
          awaitingFreshFill = true;
          waitPendingInTurn = false;
          break;
        }
        case "turn-ended": {
          if (!activeTurnId) continue;
          const endedId = activeTurnId;
          const wasCompactionTurn = endedId.startsWith("compact-");
          if (!cmd.activeStillVisible) {
            activeTurnId = undefined;
          }
          const method = cmd.outcome === "completed"
            ? "turn/completed"
            : cmd.outcome === "failed"
              ? "turn/failed"
              : "turn/cancelled";
          const beforeState = monitor.stateFor(backend, threadId);
          const beforeStarts = startCalls.length;
          await emit({
            method,
            params: { threadId, ...(!cmd.omitTurnId ? { turnId: endedId } : {}) },
          } as AgentEvent["notification"]);
          if (cmd.activeStillVisible && activeTurnId === endedId) {
            activeTurnId = undefined;
          }

          if (wasCompactionTurn && cmd.outcome === "completed" && backend === "acp:antigravity") {
            lastFill = undefined;
            awaitingFreshFill = true;
          }
          if (wasCompactionTurn) {
            expect(
              monitor.stateFor(backend, threadId)?.lastActivityAt,
              "compaction turn end must never arm lastActivityAt",
            ).toBeUndefined();
            if (cmd.outcome === "completed" && backend === "acp:antigravity") {
              expect(
                monitor.stateFor(backend, threadId)?.lastFill,
                "deferred-fill compaction turn end must not keep stale pre-compaction fill",
              ).toBeUndefined();
            }
          }

          // Oracle: if a non-compaction turn completed cleanly while armed, rule enabled,
          // wait registered during the turn (after any earlier compaction), check both
          // positive (fill >= preSleepTriggerTokens) and negative (fill < preSleepTriggerTokens) bounds.
          const resolvedThreshold = resolveAutoCompactionThreshold({
            rules: effectiveAutoCompactionRules(rules()),
            backend,
            model,
            reportedContextWindow: windowTokens,
          });
          const preSleepTrigger = resolvedThreshold?.preSleepTriggerTokens;
          if (
            !wasCompactionTurn
            && cmd.outcome === "completed"
            && ruleEnabled
            && waitPendingInTurn
            && beforeState?.phase === "armed"
            && beforeState.ignoreTurnEndId === undefined
            && lastFill !== undefined
            && !awaitingFreshFill
            && preSleepTrigger !== undefined
            && lastFill < thresholdTrigger
          ) {
            if (lastFill >= preSleepTrigger) {
              expect(startCalls.length, `expected pre-sleep start after wait registered (lastFill=${lastFill}, preSleepTrigger=${preSleepTrigger})`).toBeGreaterThan(beforeStarts);
              // If pre-sleep compaction was transiently deferred (busy), lastActivityAt must still be anchored
              // so the thread's warm idle-cache-expiry fallback remains armed!
              if (startMode === "busy") {
                expect(
                  monitor.stateFor(backend, threadId)?.lastActivityAt,
                  "transient busy pre-sleep must preserve lastActivityAt for warm idle fallback",
                ).toBe(now);
              }
            } else {
              expect(startCalls.length, `unexpected pre-sleep start below threshold (lastFill=${lastFill}, preSleepTrigger=${preSleepTrigger})`).toBe(beforeStarts);
            }
          }
          if (awaitingFreshFill && startCalls.length > beforeStarts) {
            throw new Error("turn-ended started compaction while awaiting fresh post-compaction fill");
          }
          waitPendingInTurn = false;
          break;
        }
        case "advance-clock": {
          now = Math.max(0, now + cmd.ms);
          await fireDueTimers();
          break;
        }
        case "set-start-mode":
          startMode = cmd.mode;
          break;
        case "set-rule-enabled":
          if (ruleEnabled !== cmd.enabled) {
            ruleEnabled = cmd.enabled;
            // Rule changes reset non-in-flight monitor state until a fresh fill arrives.
            const currentPhase = monitor.stateFor(backend, threadId)?.phase;
            if (currentPhase !== "steering" && currentPhase !== "starting" && currentPhase !== "compacting") {
              lastFill = undefined;
              waitPendingInTurn = false;
            }
          }
          break;
        case "restart-monitor": {
          if (activeTurnId) continue;
          monitor.dispose();
          expect(timers.size).toBe(0);
          monitor = makeMonitor();
          monitor.start();
          lastFill = undefined;
          waitPendingInTurn = false;
          awaitingFreshFill = false;
          break;
        }
      }

      const state = monitor.stateFor(backend, threadId);
      // Invariant 1: Never steer unless threshold was exceeded!
      if (!sawThresholdExceed) {
        expect(steerCalls, "pre-sleep/idle must never steer mid-turn").toBe(0);
      }
      // Invariant 2: Proactive pre-sleep or idle-cache-expiry never puts thread into held!
      if (!sawThresholdExceed && state) {
        expect(state.phase, "proactive compaction must never enter held").not.toBe("held");
      }
      // Invariant 3: When starting/compacting, via is always defined.
      if (state?.phase === "starting" || state?.phase === "compacting") {
        expect(state.via).toBeDefined();
      }
      // Invariant 4: Non-Claude backends never query Claude prompt cache tier.
      if (backend !== "claude") {
        expect(tierCalls, "non-Claude backends must never call resolvePromptCacheTier").toBe(0);
      }
    }
  } finally {
    monitor.dispose();
    expect(timers.size).toBe(0);
  }
}

describe("ThreadAutoCompactionMonitor pre-sleep and idle model (MBT)", () => {
  // Pinned counterexample (seed -1310808936): a transient busy response on pre-sleep
  // compaction must keep lastActivityAt anchored so warm idle-cache-expiry fallback stays armed.
  it("preserves lastActivityAt for idle fallback when pre-sleep compaction is transiently busy", () =>
    replayPreSleepScenario({
      backend: "acp:antigravity",
      commands: [
        { kind: "fill", tokens: 370_000 },
        { kind: "turn-started" },
        { kind: "wait-registered" },
        { kind: "set-start-mode", mode: "busy" },
        { kind: "turn-ended", outcome: "completed" },
        { kind: "compaction-observed" },
      ],
    }));

  // Pinned regression: a wait registered AFTER an earlier provider compaction in the same turn
  // must clear ignoreTurnEndId and still trigger pre-sleep compaction when fill grows back.
  it("still triggers pre-sleep compaction when wait-registered follows an earlier compaction-observed in the same turn", () =>
    replayPreSleepScenario({
      backend: "codex",
      commands: [
        { kind: "turn-started" },
        { kind: "fill", tokens: 195_000 },
        { kind: "compaction-observed" },
        { kind: "fill", tokens: 195_000 },
        { kind: "wait-registered" },
        { kind: "turn-ended", outcome: "completed" },
      ],
    }));

  // Pinned regression: a resumed thread registering a wait during a running turn before its
  // first fill arrives still compacts on clean turn end once fill reaches preSleepTriggerTokens.
  it("triggers pre-sleep compaction when wait-registered arrives before the first fill of a running turn", () =>
    replayPreSleepScenario({
      backend: "codex",
      commands: [
        { kind: "turn-started" },
        { kind: "wait-registered" },
        { kind: "fill", tokens: 195_000 },
        { kind: "turn-ended", outcome: "completed" },
      ],
    }));

  // Pinned regression (seed 839834593): disabling a rule mid-compaction must keep the
  // compaction turn's turn-end suppressed so its completion never re-arms lastActivityAt.
  it("suppresses compaction turn-end even when the rule is disabled before the compaction turn finishes", () =>
    replayPreSleepScenario({
      backend: "codex",
      commands: [
        { kind: "fill", tokens: 420_000 },
        { kind: "set-rule-enabled", enabled: false },
        { kind: "fill", tokens: 40_000 },
        { kind: "turn-ended", outcome: "completed", activeStillVisible: false },
      ],
    }));

  it("preserves pre-sleep, idle-cache-expiry, and never-steer/never-hold invariants", async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, replayPreSleepScenario), {
      numRuns: Number(process.env.MBT_RUNS ?? 20),
    });
  });
});
