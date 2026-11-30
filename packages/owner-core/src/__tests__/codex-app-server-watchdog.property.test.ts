import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CODEX_APP_SERVER_MAX_OWN_RSS_BYTES,
  DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS,
  decideCodexAppServerRecycle,
  decideCodexAppServerRssDrain,
  type CodexAppServerProcessSample,
  type CodexAppServerRecycleSettings,
} from "../codex-app-server/app-server-recycle-policy";
import {
  DEFAULT_CODEX_TURN_SILENT_WATCHDOG_MS,
  INITIAL_CODEX_SILENT_WATCHDOG_STATE,
  MAX_CODEX_WATCHDOG_EARLY_ENTRIES,
  evaluateCodexSilentWatchdog,
  stepCodexSilentWatchdog,
  type CodexSilentWatchdogState,
} from "../codex-app-server/app-server-silent-watchdog";

const TIMEOUT_MS = DEFAULT_CODEX_TURN_SILENT_WATCHDOG_MS;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const settingsArb: fc.Arbitrary<CodexAppServerRecycleSettings> = fc.record({
  enabled: fc.boolean(),
  idleMs: fc.integer({ min: 60_000, max: 2 * HOUR }),
  maxUptimeMs: fc.integer({ min: MINUTE, max: 24 * HOUR }),
  maxChildProcesses: fc.integer({ min: 1, max: 200 }),
  maxOpenFds: fc.integer({ min: 16, max: 4_096 }),
  maxOwnRssBytes: fc.integer({ min: 64 * 1024 * 1024, max: 4 * 1024 * 1024 * 1024 }),
  turnSilentWatchdogMs: fc.integer({ min: 1_000, max: 10 * MINUTE }),
  minUptimeMs: fc.integer({ min: 0, max: 4 * HOUR }),
});

const sampleArb: fc.Arbitrary<CodexAppServerProcessSample> = fc.record({
  pid: fc.integer({ min: 1, max: 99_999 }),
  startedAt: fc.constant(0),
  uptimeMs: fc.integer({ min: 0, max: 30 * HOUR }),
  childProcessCount: fc.option(fc.integer({ min: 0, max: 300 }), { nil: undefined }),
  openFdCount: fc.option(fc.integer({ min: 0, max: 5_000 }), { nil: undefined }),
  ownRssBytes: fc.option(fc.integer({ min: 0, max: 5 * 1024 * 1024 * 1024 }), { nil: undefined }),
}).map((value) => ({ ...value, sampledAt: value.uptimeMs }));

describe("Codex app server own-RSS recycle and drain policy", () => {
  it("decideCodexAppServerRssDrain agrees with the own-rss reason in decideCodexAppServerRecycle", () => {
    fc.assert(fc.property(settingsArb, sampleArb, (settings, sample) => {
      const reasons = decideCodexAppServerRecycle(settings, sample);
      const drain = decideCodexAppServerRssDrain(settings, sample);
      expect(drain).toBe(reasons.includes("own-rss"));
    }));
  });

  it("never recycles or drains when disabled or younger than minUptimeMs", () => {
    fc.assert(fc.property(settingsArb, sampleArb, (settings, sample) => {
      if (!settings.enabled || sample.uptimeMs < settings.minUptimeMs) {
        expect(decideCodexAppServerRecycle(settings, sample)).toEqual([]);
        expect(decideCodexAppServerRssDrain(settings, sample)).toBe(false);
      }
    }));
  });

  it("drains at or above the 1.5 GiB own-RSS ceiling once minUptimeMs has elapsed", () => {
    const settings = DEFAULT_CODEX_APP_SERVER_RECYCLE_SETTINGS;
    const base: CodexAppServerProcessSample = {
      pid: 42,
      startedAt: 0,
      sampledAt: HOUR,
      uptimeMs: HOUR,
      childProcessCount: 2,
      openFdCount: 32,
    };
    expect(decideCodexAppServerRssDrain(settings, {
      ...base,
      ownRssBytes: DEFAULT_CODEX_APP_SERVER_MAX_OWN_RSS_BYTES - 1,
    })).toBe(false);
    expect(decideCodexAppServerRssDrain(settings, {
      ...base,
      ownRssBytes: DEFAULT_CODEX_APP_SERVER_MAX_OWN_RSS_BYTES,
    })).toBe(true);
    expect(decideCodexAppServerRecycle(settings, {
      ...base,
      ownRssBytes: DEFAULT_CODEX_APP_SERVER_MAX_OWN_RSS_BYTES,
    })).toEqual(["own-rss"]);
  });
});

type WatchdogOp =
  | { kind: "accept"; thread: string }
  | { kind: "progress"; thread: string }
  | { kind: "buffering"; thread: string; buffering: boolean }
  | { kind: "end"; thread: string }
  | { kind: "inbound" }
  | { kind: "open-request"; thread?: string }
  | { kind: "resolve-request" }
  | { kind: "advance"; ms: number }
  | { kind: "reset" };

const prototypeThreadIds = ["constructor", "__proto__", "toString"];
const threadArb = fc.constantFrom("t1", "t2", "t3", ...prototypeThreadIds);

const opArb: fc.Arbitrary<WatchdogOp> = fc.oneof(
  { weight: 4, arbitrary: threadArb.map((thread) => ({ kind: "accept" as const, thread })) },
  { weight: 3, arbitrary: threadArb.map((thread) => ({ kind: "progress" as const, thread })) },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant("buffering" as const),
      thread: threadArb,
      buffering: fc.boolean(),
    }),
  },
  { weight: 3, arbitrary: threadArb.map((thread) => ({ kind: "end" as const, thread })) },
  { weight: 2, arbitrary: fc.constant({ kind: "inbound" as const }) },
  {
    weight: 2,
    arbitrary: fc.option(threadArb, { nil: undefined }).map((thread) => ({
      kind: "open-request" as const,
      ...(thread ? { thread } : {}),
    })),
  },
  { weight: 2, arbitrary: fc.constant({ kind: "resolve-request" as const }) },
  { weight: 5, arbitrary: fc.integer({ min: 0, max: TIMEOUT_MS + 30_000 }).map((ms) => ({ kind: "advance" as const, ms })) },
  { weight: 1, arbitrary: fc.constant({ kind: "reset" as const }) },
);

const opsArb = fc.array(opArb, { minLength: 10, maxLength: 60, size: "max" });

type OracleTurn = {
  turnId: string;
  acceptedAt: number;
  sawProgress: boolean;
  safetyBuffering: boolean;
};

describe("Codex accepted-turn silent-hang watchdog model", () => {
  it("matches the safety oracle across arbitrary turn, approval, buffering, and silence sequences", () => {
    fc.assert(fc.property(opsArb, (ops) => {
      let state: CodexSilentWatchdogState = INITIAL_CODEX_SILENT_WATCHDOG_STATE;
      const oracleTurns = new Map<string, OracleTurn>();
      let oraclePendingRequests = 0;
      let oracleLastInbound: number | undefined;
      let now = 1_000;
      let seq = 0;

      for (const op of ops) {
        switch (op.kind) {
          case "accept": {
            if (oracleTurns.has(op.thread)) break;
            const turnId = `turn-${++seq}`;
            state = stepCodexSilentWatchdog(state, { kind: "turn-accepted", threadId: op.thread, turnId, now });
            oracleTurns.set(op.thread, { turnId, acceptedAt: now, sawProgress: false, safetyBuffering: false });
            oracleLastInbound = oracleLastInbound === undefined ? now : Math.max(oracleLastInbound, now);
            break;
          }
          case "progress": {
            const existing = oracleTurns.get(op.thread);
            if (!existing) break;
            state = stepCodexSilentWatchdog(state, {
              kind: "turn-progress",
              threadId: op.thread,
              turnId: existing.turnId,
              now,
            });
            existing.sawProgress = true;
            oracleLastInbound = oracleLastInbound === undefined ? now : Math.max(oracleLastInbound, now);
            break;
          }
          case "buffering": {
            const existing = oracleTurns.get(op.thread);
            if (!existing) break;
            state = stepCodexSilentWatchdog(state, {
              kind: "turn-safety-buffering",
              threadId: op.thread,
              buffering: op.buffering,
              now,
            });
            existing.safetyBuffering = op.buffering;
            oracleLastInbound = oracleLastInbound === undefined ? now : Math.max(oracleLastInbound, now);
            break;
          }
          case "end": {
            const existing = oracleTurns.get(op.thread);
            if (!existing) break;
            state = stepCodexSilentWatchdog(state, {
              kind: "turn-ended",
              threadId: op.thread,
              turnId: existing.turnId,
              now,
            });
            oracleTurns.delete(op.thread);
            oracleLastInbound = oracleLastInbound === undefined ? now : Math.max(oracleLastInbound, now);
            break;
          }
          case "inbound":
            state = stepCodexSilentWatchdog(state, { kind: "inbound-activity", now });
            oracleLastInbound = oracleLastInbound === undefined ? now : Math.max(oracleLastInbound, now);
            break;
          case "open-request": {
            state = stepCodexSilentWatchdog(state, {
              kind: "server-request-opened",
              ...(op.thread ? { threadId: op.thread } : {}),
              now,
            });
            oraclePendingRequests += 1;
            const existing = op.thread ? oracleTurns.get(op.thread) : undefined;
            if (existing) existing.sawProgress = true;
            oracleLastInbound = oracleLastInbound === undefined ? now : Math.max(oracleLastInbound, now);
            break;
          }
          case "resolve-request":
            if (oraclePendingRequests === 0) break;
            state = stepCodexSilentWatchdog(state, { kind: "server-request-resolved", now });
            oraclePendingRequests -= 1;
            oracleLastInbound = oracleLastInbound === undefined ? now : Math.max(oracleLastInbound, now);
            break;
          case "advance":
            now += op.ms;
            break;
          case "reset":
            state = stepCodexSilentWatchdog(state, { kind: "reset" });
            oracleTurns.clear();
            oraclePendingRequests = 0;
            oracleLastInbound = undefined;
            break;
        }

        const decision = evaluateCodexSilentWatchdog({ state, now, timeoutMs: TIMEOUT_MS });
        expect(Object.keys(state.turns).sort()).toEqual([...oracleTurns.keys()].sort());
        const turns = [...oracleTurns.values()];
        const anyProgress = turns.some((turn) => turn.sawProgress);
        const anyBuffering = turns.some((turn) => turn.safetyBuffering);
        const processSilentMs = oracleLastInbound !== undefined ? now - oracleLastInbound : 0;
        const anyTimedOut = turns.some((turn) => !turn.sawProgress && now - turn.acceptedAt >= TIMEOUT_MS);

        if (oraclePendingRequests > 0) {
          expect(decision.kind).not.toBe("silent-hang");
        }
        if (anyProgress || anyBuffering || turns.length === 0 || processSilentMs < TIMEOUT_MS) {
          expect(decision.kind).not.toBe("silent-hang");
        }
        const expectedHang =
          turns.length > 0
          && oraclePendingRequests === 0
          && !anyProgress
          && !anyBuffering
          && processSilentMs >= TIMEOUT_MS
          && anyTimedOut;
        expect(decision.kind === "silent-hang").toBe(expectedHang);
      }
    }));
  });

  it("triggers silent-hang at exactly 120s of silence after turn acceptance, and not at 119,999ms", () => {
    const state = stepCodexSilentWatchdog(INITIAL_CODEX_SILENT_WATCHDOG_STATE, {
      kind: "turn-accepted",
      threadId: "thread-1",
      turnId: "turn-1",
      now: 10_000,
    });
    expect(evaluateCodexSilentWatchdog({ state, now: 10_000 + TIMEOUT_MS - 1, timeoutMs: TIMEOUT_MS }))
      .toEqual({ kind: "blocked", reason: "process-active" });
    expect(evaluateCodexSilentWatchdog({ state, now: 10_000 + TIMEOUT_MS, timeoutMs: TIMEOUT_MS }))
      .toEqual({
        kind: "silent-hang",
        silentMs: TIMEOUT_MS,
        hungTurns: [{ threadId: "thread-1", turnId: "turn-1", silentMs: TIMEOUT_MS }],
      });
  });

  it("never flags an active turn that already produced progress, even across a long quiet command", () => {
    let state = stepCodexSilentWatchdog(INITIAL_CODEX_SILENT_WATCHDOG_STATE, {
      kind: "turn-accepted",
      threadId: "thread-1",
      turnId: "turn-1",
      now: 0,
    });
    state = stepCodexSilentWatchdog(state, {
      kind: "turn-progress",
      threadId: "thread-1",
      turnId: "turn-1",
      now: 250,
    });
    expect(evaluateCodexSilentWatchdog({ state, now: 10 * MINUTE, timeoutMs: TIMEOUT_MS }))
      .toEqual({ kind: "blocked", reason: "active-progress" });
  });

  it.each(["thread-1", ...prototypeThreadIds])("retains early progress for thread %s", (threadId) => {
    let progressFirst = stepCodexSilentWatchdog(INITIAL_CODEX_SILENT_WATCHDOG_STATE, {
      kind: "turn-progress",
      threadId,
      turnId: "turn-1",
      now: 100,
    });
    expect(Object.entries(progressFirst.earlyProgress)).toEqual([[threadId, "turn-1"]]);
    progressFirst = stepCodexSilentWatchdog(progressFirst, {
      kind: "turn-accepted",
      threadId,
      turnId: "turn-1",
      now: 110,
    });
    expect(Object.keys(progressFirst.earlyProgress)).toEqual([]);
    expect(evaluateCodexSilentWatchdog({ state: progressFirst, now: 10 * MINUTE, timeoutMs: TIMEOUT_MS }))
      .toEqual({ kind: "blocked", reason: "active-progress" });
  });

  it.each(["thread-1", ...prototypeThreadIds])("retains an early terminal event for thread %s", (threadId) => {
    let endedFirst = stepCodexSilentWatchdog(INITIAL_CODEX_SILENT_WATCHDOG_STATE, {
      kind: "turn-ended",
      threadId,
      turnId: "turn-2",
      now: 200,
    });
    expect(Object.entries(endedFirst.earlyEnded)).toEqual([[threadId, "turn-2"]]);
    endedFirst = stepCodexSilentWatchdog(endedFirst, {
      kind: "turn-accepted",
      threadId,
      turnId: "turn-2",
      now: 210,
    });
    expect(Object.keys(endedFirst.earlyEnded)).toEqual([]);
    expect(evaluateCodexSilentWatchdog({ state: endedFirst, now: 10 * MINUTE, timeoutMs: TIMEOUT_MS }))
      .toEqual({ kind: "healthy" });
  });

  it.each(prototypeThreadIds)("keeps buffering and approval events from adding an untracked turn for %s", (threadId) => {
    const buffering = stepCodexSilentWatchdog(INITIAL_CODEX_SILENT_WATCHDOG_STATE, {
      kind: "turn-safety-buffering",
      threadId,
      buffering: true,
      now: 100,
    });
    const approval = stepCodexSilentWatchdog(INITIAL_CODEX_SILENT_WATCHDOG_STATE, {
      kind: "server-request-opened",
      threadId,
      now: 100,
    });
    expect({
      bufferingTurns: Object.keys(buffering.turns),
      approvalTurns: Object.keys(approval.turns),
      pendingServerRequests: approval.pendingServerRequests,
    }).toEqual({ bufferingTurns: [], approvalTurns: [], pendingServerRequests: 1 });
  });

  it("blocks while waiting for a server request and resets the silence clock on resolution", () => {
    let state = stepCodexSilentWatchdog(INITIAL_CODEX_SILENT_WATCHDOG_STATE, {
      kind: "turn-accepted",
      threadId: "thread-1",
      turnId: "turn-1",
      now: 0,
    });
    // Server request on an unrelated thread still blocks the watchdog and resets the process clock.
    state = stepCodexSilentWatchdog(state, { kind: "server-request-opened", now: 10_000 });
    expect(evaluateCodexSilentWatchdog({ state, now: 10 * MINUTE, timeoutMs: TIMEOUT_MS }))
      .toEqual({ kind: "blocked", reason: "pending-server-request" });
    state = stepCodexSilentWatchdog(state, { kind: "server-request-resolved", now: 10 * MINUTE });
    expect(evaluateCodexSilentWatchdog({ state, now: 10 * MINUTE + TIMEOUT_MS - 1, timeoutMs: TIMEOUT_MS }))
      .toEqual({ kind: "blocked", reason: "process-active" });
    expect(evaluateCodexSilentWatchdog({ state, now: 10 * MINUTE + TIMEOUT_MS, timeoutMs: TIMEOUT_MS }).kind)
      .toBe("silent-hang");
  });

  // Counterexample F2: trailing turnId-less notification after Turn 1 must not poison Turn 2.
  it("does not let a trailing turnId-less event from an earlier turn silence-mask the next accepted turn", () => {
    let state = stepCodexSilentWatchdog(INITIAL_CODEX_SILENT_WATCHDOG_STATE, {
      kind: "turn-accepted",
      threadId: "thread-1",
      turnId: "turn-1",
      now: 1_000,
    });
    state = stepCodexSilentWatchdog(state, {
      kind: "turn-ended",
      threadId: "thread-1",
      turnId: "turn-1",
      now: 2_000,
    });
    // Trailing thread/tokenUsage/updated arrives with no turnId after Turn 1 ended.
    state = stepCodexSilentWatchdog(state, {
      kind: "turn-progress",
      threadId: "thread-1",
      now: 2_050,
    });
    // Turn 2 is accepted and then hangs silently for 120s.
    state = stepCodexSilentWatchdog(state, {
      kind: "turn-accepted",
      threadId: "thread-1",
      turnId: "turn-2",
      now: 10_000,
    });
    expect(state.turns["thread-1"]?.sawProgress).toBe(false);
    expect(evaluateCodexSilentWatchdog({ state, now: 10_000 + TIMEOUT_MS, timeoutMs: TIMEOUT_MS })).toEqual({
      kind: "silent-hang",
      silentMs: TIMEOUT_MS,
      hungTurns: [{ threadId: "thread-1", turnId: "turn-2", silentMs: TIMEOUT_MS }],
    });
  });

  // Counterexample F4: synthetic pending: turnId adopts real turnId on progress and clears on end.
  it("adopts the real turnId for a pending placeholder turn on progress and clears on turn-ended", () => {
    let state = stepCodexSilentWatchdog(INITIAL_CODEX_SILENT_WATCHDOG_STATE, {
      kind: "turn-accepted",
      threadId: "thread-1",
      turnId: "pending:thread-1:1",
      now: 1_000,
    });
    state = stepCodexSilentWatchdog(state, {
      kind: "turn-progress",
      threadId: "thread-1",
      turnId: "turn-real-1",
      now: 1_500,
    });
    expect(state.turns["thread-1"]).toMatchObject({ turnId: "turn-real-1", sawProgress: true });
    expect(evaluateCodexSilentWatchdog({ state, now: 10 * MINUTE, timeoutMs: TIMEOUT_MS }))
      .toEqual({ kind: "blocked", reason: "active-progress" });

    state = stepCodexSilentWatchdog(state, {
      kind: "turn-ended",
      threadId: "thread-1",
      turnId: "turn-real-1",
      now: 2_000,
    });
    expect(state.turns["thread-1"]).toBeUndefined();
    expect(evaluateCodexSilentWatchdog({ state, now: 10 * MINUTE, timeoutMs: TIMEOUT_MS }))
      .toEqual({ kind: "healthy" });
  });

  // Scaling bound F3: untracked sub-agent streaming deltas stay O(1) bounded and avoid redundant copies.
  it("bounds earlyProgress and earlyEnded maps under high-volume untracked streaming deltas", () => {
    let state = INITIAL_CODEX_SILENT_WATCHDOG_STATE;
    let sameRefSkips = 0;
    for (let threadIndex = 0; threadIndex < 200; threadIndex += 1) {
      const threadId = `subagent-${threadIndex}`;
      const turnId = `subturn-${threadIndex}`;
      const ts = 10_000 + threadIndex;
      for (let delta = 0; delta < 10; delta += 1) {
        const next = stepCodexSilentWatchdog(state, {
          kind: "turn-progress",
          threadId,
          turnId,
          now: ts,
        });
        if (next === state) sameRefSkips += 1;
        state = next;
      }
      state = stepCodexSilentWatchdog(state, {
        kind: "turn-ended",
        threadId: `ended-${threadId}`,
        turnId,
        now: ts,
      });
    }
    for (const threadId of prototypeThreadIds) {
      state = stepCodexSilentWatchdog(state, { kind: "turn-progress", threadId, turnId: "turn-1", now: 11_000 });
      // Use a different snapshot to test the terminal cache without clearing the early progress entry.
      const ended = stepCodexSilentWatchdog(state, { kind: "turn-ended", threadId, turnId: "turn-1", now: 11_000 });
      expect(Object.keys(state.earlyProgress)).toHaveLength(MAX_CODEX_WATCHDOG_EARLY_ENTRIES);
      expect(Object.keys(ended.earlyEnded)).toHaveLength(MAX_CODEX_WATCHDOG_EARLY_ENTRIES);
      expect(Object.entries(state.earlyProgress)).toContainEqual([threadId, "turn-1"]);
      expect(Object.entries(ended.earlyEnded)).toContainEqual([threadId, "turn-1"]);
    }
    // Repeated deltas for the same untracked (threadId, turnId, ts) reuse state without copying.
    expect(sameRefSkips).toBe(200 * 9);
  });
});
