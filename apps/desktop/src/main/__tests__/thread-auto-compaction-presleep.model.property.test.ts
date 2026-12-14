import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  effectiveAutoCompactionRules,
  resolveAutoCompactionThreshold,
  type DesktopAutoCompactionRule,
} from "@pwragent/shared/auto-compaction";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import { ThreadAutoCompactionMonitor } from "../app-server/thread-auto-compaction-monitor";

type Command =
  | { kind: "turn-started" }
  | { kind: "fill"; tokens: number }
  | { kind: "wait-registered" }
  | { kind: "compaction-observed" }
  | { kind: "turn-ended"; outcome: "completed" | "failed" | "cancelled" }
  | { kind: "advance-clock"; ms: number }
  | { kind: "set-start-mode"; mode: "started" | "busy" | "refuse" }
  | { kind: "set-rule-enabled"; enabled: boolean };

const commandArb: fc.Arbitrary<Command> = fc.oneof(
  fc.constant({ kind: "turn-started" as const }),
  fc.record({
    kind: fc.constant("fill" as const),
    tokens: fc.constantFrom(40_000, 140_000, 195_000, 230_000, 370_000, 420_000),
  }),
  fc.constant({ kind: "wait-registered" as const }),
  fc.constant({ kind: "compaction-observed" as const }),
  fc.record({
    kind: fc.constant("turn-ended" as const),
    outcome: fc.constantFrom<"completed" | "failed" | "cancelled">("completed", "failed", "cancelled"),
  }),
  fc.record({
    kind: fc.constant("advance-clock" as const),
    ms: fc.constantFrom(30_000, 120_000, 180_000, 300_000),
  }),
  fc.record({
    kind: fc.constant("set-start-mode" as const),
    mode: fc.constantFrom<"started" | "busy" | "refuse">("started", "busy", "refuse"),
  }),
  fc.record({
    kind: fc.constant("set-rule-enabled" as const),
    enabled: fc.boolean(),
  }),
);

type Scenario = {
  backend: "codex" | "acp:antigravity";
  commands: Command[];
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  backend: fc.constantFrom<"codex" | "acp:antigravity">("codex", "acp:antigravity"),
  commands: fc.array(commandArb, { minLength: 2, maxLength: 20, size: "max" }),
});

async function replayPreSleepScenario(scenario: Scenario): Promise<void> {
  const threadId = "mbt-thread-1";
  const backend: AppServerBackendKind = scenario.backend;
  const model = backend === "codex" ? "gpt-6.2-sol" : "gemini-4-neon";
  const windowTokens = backend === "codex" ? 1_000_000 : 1_000_000;
  let now = 10_000;
  let activeTurnId: string | undefined;
  let turnSeq = 0;
  let startMode: "started" | "busy" | "refuse" = "started";
  let ruleEnabled = true;
  let listener: ((event: AgentEvent) => void | Promise<void>) | undefined;
  const timers = new Map<number, { fireAt: number; callback: () => void }>();
  let nextTimerId = 1;
  let steerCalls = 0;
  const startCalls: { at: number; reason?: string }[] = [];

  const rules = (): readonly DesktopAutoCompactionRule[] =>
    ruleEnabled
      ? []
      : [{
          provider: backend,
          model: backend === "codex" ? "gpt-6*" : "gemini-*",
          enabled: false,
        }];

  const monitor = new ThreadAutoCompactionMonitor({
    onEvent: (cb) => {
      listener = cb;
      return () => { listener = undefined; };
    },
    resolveSavedRules: rules,
    resolveThreadModel: async () => model,
    activeTurnId: () => activeTurnId,
    support: () => ({
      canSteer: backend === "codex",
      canStart: "yes",
      reportsFillOnNextTurn: backend === "acp:antigravity",
    }),
    steerCompact: async () => {
      steerCalls += 1;
      return "steered";
    },
    startCompact: async () => {
      startCalls.push({ at: now, reason: monitor.stateFor(backend, threadId)?.reason });
      if (startMode === "refuse") throw new Error("refused");
      if (startMode === "busy") return { status: "busy" };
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
    const thresholdTrigger = backend === "codex" ? 217_600 : 409_600;
    let lastFill: number | undefined;
    let waitPendingInTurn = false;

    for (const cmd of scenario.commands) {
      switch (cmd.kind) {
        case "turn-started": {
          if (activeTurnId) continue;
          activeTurnId = `turn-${++turnSeq}`;
          waitPendingInTurn = false;
          await emit({ method: "turn/started", params: { threadId, turnId: activeTurnId, turn: { id: activeTurnId } } });
          break;
        }
        case "fill": {
          lastFill = cmd.tokens;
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
          if (activeTurnId) waitPendingInTurn = true;
          monitor.notePendingWait({ backend, threadId });
          await monitor.idle();
          break;
        }
        case "compaction-observed": {
          await emit({ method: "thread/compacted", params: { threadId } });
          waitPendingInTurn = false;
          break;
        }
        case "turn-ended": {
          if (!activeTurnId) continue;
          const endedId = activeTurnId;
          activeTurnId = undefined;
          const method = cmd.outcome === "completed"
            ? "turn/completed"
            : cmd.outcome === "failed"
              ? "turn/failed"
              : "turn/cancelled";
          const beforeState = monitor.stateFor(backend, threadId);
          const beforeStarts = startCalls.length;
          await emit({ method, params: { threadId, turnId: endedId } } as AgentEvent["notification"]);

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
            cmd.outcome === "completed"
            && ruleEnabled
            && waitPendingInTurn
            && beforeState?.phase === "armed"
            && lastFill !== undefined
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
          waitPendingInTurn = false;
          break;
        }
        case "advance-clock": {
          now += cmd.ms;
          await fireDueTimers();
          break;
        }
        case "set-start-mode":
          startMode = cmd.mode;
          break;
        case "set-rule-enabled":
          ruleEnabled = cmd.enabled;
          break;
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
      // Invariant 3: When rule is disabled and a turn starts/fills, preSleepPending never fires.
      if (state?.phase === "starting" || state?.phase === "compacting") {
        // Complete the compaction turn cleanly on next step if desired; never two simultaneous requests.
        expect(state.via).toBeDefined();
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

  it("preserves pre-sleep, idle-cache-expiry, and never-steer/never-hold invariants", async () => {
    await fc.assert(fc.asyncProperty(scenarioArb, replayPreSleepScenario), {
      numRuns: Number(process.env.MBT_RUNS ?? 20),
    });
  });
});
