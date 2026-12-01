import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import type { BackendRateLimitSummary } from "@pwragent/shared/contracts/backend";
import type { AppServerBackendKind } from "@pwragent/shared/contracts/normalized-app-server";
import type { DesktopTurnRecoverySettings } from "@pwragent/shared/turn-recovery";
import {
  ThreadTurnRecoveryController,
  type ThreadTurnRecoveryHost,
  type TurnRecoveryDispatchResult,
} from "../app-server/thread-turn-recovery-controller";

type ScheduledTimer = {
  id: number;
  at: number;
  callback: () => void;
  cleared: boolean;
};

function createHarness(options?: {
  settings?: DesktopTurnRecoverySettings;
  rateLimits?: Partial<Record<AppServerBackendKind, BackendRateLimitSummary[]>>;
  dispatchImpl?: (params: {
    backend: AppServerBackendKind;
    threadId: string;
    promptText: string;
    manual: boolean;
  }) => Promise<TurnRecoveryDispatchResult>;
}) {
  let now = 1_700_000_000_000;
  let nextTimerId = 1;
  const timers: ScheduledTimer[] = [];
  const listeners = new Set<(event: AgentEvent) => void | Promise<void>>();
  const published: AgentEvent[] = [];
  const dispatched: Array<{
    backend: AppServerBackendKind;
    threadId: string;
    promptText: string;
    manual: boolean;
  }> = [];
  let settings: DesktopTurnRecoverySettings = options?.settings ?? {
    rateLimitAutoContinue: false,
    transientErrorAutoRetry: true,
  };
  let turnRunning = false;
  const rateLimits = options?.rateLimits ?? {};

  const host: ThreadTurnRecoveryHost = {
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    resolveSettings: () => settings,
    resolveBackendRateLimits: (backend) => rateLimits[backend],
    resolveThreadModel: async () => "gpt-5.4",
    resolveThreadContext: ({ ended }) => ({
      turnRunning: ended ? false : turnRunning,
      hasQueuedWork: false,
      archived: false,
      settled: false,
      locked: false,
    }),
    dispatchRecovery: async (params) => {
      dispatched.push(params);
      if (options?.dispatchImpl) {
        return await options.dispatchImpl(params);
      }
      return { status: "started", turnId: `recovery-turn-${dispatched.length}` };
    },
    publish: async (event) => {
      published.push(event);
    },
    log: {
      info: vi.fn(),
      warn: vi.fn(),
    },
    now: () => now,
    random: () => 0,
    setTimer: (callback, ms) => {
      const timer: ScheduledTimer = {
        id: nextTimerId++,
        at: now + ms,
        callback,
        cleared: false,
      };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => {
      (handle as ScheduledTimer).cleared = true;
    },
  };

  const controller = new ThreadTurnRecoveryController(host);
  controller.start();

  const emit = async (event: AgentEvent) => {
    for (const listener of listeners) {
      await listener(event);
    }
    await controller.idle();
  };

  const advanceToNextTimer = async (): Promise<boolean> => {
    const active = timers.filter((timer) => !timer.cleared).sort((a, b) => a.at - b.at);
    const next = active[0];
    if (!next) return false;
    now = Math.max(now, next.at);
    next.cleared = true;
    next.callback();
    await controller.idle();
    return true;
  };

  return {
    controller,
    dispatched,
    published,
    timers,
    emit,
    advanceToNextTimer,
    getNow: () => now,
    setNow: (value: number) => {
      now = value;
    },
    setSettings: (next: DesktopTurnRecoverySettings) => {
      settings = next;
    },
    setTurnRunning: (value: boolean) => {
      turnRunning = value;
    },
  };
}

describe("ThreadTurnRecoveryController", () => {
  it("retries transient 5xx failures with exponential backoff up to 4 attempts and stops exhausted", async () => {
    const h = createHarness();

    for (let attempt = 1; attempt <= 5; attempt++) {
      await h.emit({
        backend: "codex",
        notification: {
          method: "turn/failed",
          params: {
            threadId: "thread-1",
            turnId: `turn-${attempt}`,
            turn: {
              id: `turn-${attempt}`,
              status: "failed",
              error: {
                message: "503 Service Unavailable",
                codexErrorInfo: "serverOverloaded",
              },
            },
          },
        },
      });

      const status = h.controller.readStatus("codex", "thread-1");
      if (attempt <= 4) {
        expect(status?.phase).toBe("armed");
        expect(status?.mode).toBe("transient-error");
        expect(status?.attempt).toBe(attempt);
        expect(status?.maxAttempts).toBe(4);
        expect(await h.advanceToNextTimer()).toBe(true);
        expect(h.dispatched).toHaveLength(attempt);
        expect(h.dispatched[attempt - 1]).toMatchObject({
          backend: "codex",
          threadId: "thread-1",
          promptText: "Continue where you left off.",
          manual: false,
        });
      } else {
        expect(status?.phase).toBe("exhausted");
        expect(await h.advanceToNextTimer()).toBe(false);
        expect(h.dispatched).toHaveLength(4);
      }
    }

    h.controller.dispose();
  });

  it("offers rate-limit auto-continue when disabled in settings and arms on inline opt-in", async () => {
    const now = 1_700_000_000_000;
    const resetAt = now + 120_000;
    const h = createHarness({
      settings: { rateLimitAutoContinue: false, transientErrorAutoRetry: true },
      rateLimits: {
        codex: [
          {
            name: "5h limit",
            limitId: "codex",
            usedPercent: 100,
            resetAt,
            windowMinutes: 300,
          },
        ],
      },
    });

    await h.emit({
      backend: "codex",
      notification: {
        method: "turn/failed",
        params: {
          threadId: "thread-rl",
          turnId: "t1",
          turn: {
            id: "t1",
            status: "failed",
            error: {
              message: "Usage limit exceeded",
              codexErrorInfo: "usageLimitExceeded",
            },
          },
        },
      },
    });

    // Offered only: no timer scheduled, no unsolicited dispatch.
    expect(h.controller.readStatus("codex", "thread-rl")).toMatchObject({
      phase: "offered",
      mode: "rate-limit",
      resetAt,
    });
    expect(await h.advanceToNextTimer()).toBe(false);

    // Operator opts in via inline control("arm").
    const armed = await h.controller.control({
      backend: "codex",
      threadId: "thread-rl",
      action: "arm",
    });
    expect(armed.status?.phase).toBe("armed");
    expect(await h.advanceToNextTimer()).toBe(true);
    expect(h.dispatched).toHaveLength(1);
    expect(h.dispatched[0]?.promptText).toBe("Continue where you left off.");

    h.controller.dispose();
  });

  it("arms automatically across Claude and ACP (Antigravity/Grok) when rateLimitAutoContinue is enabled", async () => {
    const now = 1_700_000_000_000;
    const h = createHarness({
      settings: { rateLimitAutoContinue: true, transientErrorAutoRetry: true },
    });

    // Claude rateLimitResetAt
    await h.emit({
      backend: "claude",
      notification: {
        method: "turn/failed",
        params: {
          threadId: "claude-1",
          turnId: "c1",
          turn: {
            id: "c1",
            status: "failed",
            error: {
              message: "You've hit your limit",
              rateLimitResetAt: now + 90_000,
            },
          },
        },
      },
    });
    expect(h.controller.readStatus("claude", "claude-1")).toMatchObject({
      phase: "armed",
      mode: "rate-limit",
      resetAt: now + 90_000,
    });

    // ACP Antigravity quotaHeldUntil
    await h.emit({
      backend: "acp:antigravity",
      notification: {
        method: "turn/failed",
        params: {
          threadId: "agy-1",
          turnId: "a1",
          turn: {
            id: "a1",
            status: "failed",
            error: {
              message: "JSON-RPC error (429): RESOURCE_EXHAUSTED",
              quotaHeldUntil: now + 60_000,
            },
          },
        },
      },
    });
    expect(h.controller.readStatus("acp:antigravity", "agy-1")).toMatchObject({
      phase: "armed",
      mode: "rate-limit",
      resetAt: now + 60_000,
    });

    h.controller.dispose();
  });

  it("disarms immediately on operator reply, cancel, archive, settle, and manual retry", async () => {
    const h = createHarness({
      settings: { rateLimitAutoContinue: true, transientErrorAutoRetry: true },
    });

    const failThread = async (threadId: string) => {
      await h.emit({
        backend: "codex",
        notification: {
          method: "turn/failed",
          params: {
            threadId,
            turnId: `t-${threadId}`,
            turn: {
              id: `t-${threadId}`,
              status: "failed",
              error: { message: "503 Service Unavailable" },
            },
          },
        },
      });
      expect(h.controller.readStatus("codex", threadId)?.phase).toBe("armed");
    };

    // 1. Operator reply
    await failThread("t-reply");
    h.controller.observeOperatorActivity({ backend: "codex", threadId: "t-reply" });
    await h.controller.idle();
    expect(h.controller.readStatus("codex", "t-reply")).toBeUndefined();

    // 2. Archive
    await failThread("t-archive");
    await h.emit({
      backend: "codex",
      notification: { method: "thread/archived", params: { threadId: "t-archive" } },
    });
    expect(h.controller.readStatus("codex", "t-archive")).toBeUndefined();

    // 3. Settle
    await failThread("t-settle");
    await h.emit({
      backend: "codex",
      notification: {
        method: "thread/settled/updated",
        params: { threadId: "t-settle", settledAt: h.getNow() },
      },
    });
    expect(h.controller.readStatus("codex", "t-settle")).toBeUndefined();

    // 4. Manual retry-now
    await failThread("t-manual");
    const retried = await h.controller.control({
      backend: "codex",
      threadId: "t-manual",
      action: "retry-now",
    });
    expect(retried.dispatched).toBe(true);
    expect(h.controller.readStatus("codex", "t-manual")).toBeUndefined();
    expect(h.dispatched.at(-1)?.manual).toBe(true);

    // 5. Never fires any cancelled timers
    expect(await h.advanceToNextTimer()).toBe(false);
    h.controller.dispose();
  });

  it("ignores non-retryable auth/billing failures and remote federation events", async () => {
    const h = createHarness();

    await h.emit({
      backend: "claude",
      notification: {
        method: "turn/failed",
        params: {
          threadId: "t-auth",
          turnId: "t1",
          turn: {
            id: "t1",
            status: "failed",
            error: { message: "401 Unauthorized", recovery: "claudeSignIn" },
          },
        },
      },
    });
    expect(h.controller.readStatus("claude", "t-auth")).toBeUndefined();

    await h.emit({
      backend: "codex",
      federationTarget: { scope: "remote", instanceId: "peer-1" },
      notification: {
        method: "turn/failed",
        params: {
          threadId: "t-remote",
          turnId: "t1",
          turn: {
            id: "t1",
            status: "failed",
            error: { message: "503 Service Unavailable" },
          },
        },
      },
    });
    expect(h.controller.readStatus("codex", "t-remote")).toBeUndefined();
    h.controller.dispose();
  });

  it("does not orphan queued turn/failed work when an earlier cancel finishes publishing", async () => {
    let releasePublish!: () => void;
    let holdCancelPublish = false;
    const base = createHarness();
    base.controller.dispose();

    const now = 1_700_000_000_000;
    const timers: Array<{ at: number; callback: () => void; cleared: boolean }> = [];
    const listeners = new Set<(event: AgentEvent) => void | Promise<void>>();
    const controller = new ThreadTurnRecoveryController({
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      resolveSettings: () => ({ rateLimitAutoContinue: true, transientErrorAutoRetry: true }),
      resolveBackendRateLimits: () => undefined,
      resolveThreadModel: async () => "gpt-5.4",
      resolveThreadContext: () => ({ turnRunning: false }),
      dispatchRecovery: async () => ({ status: "started", turnId: "rec-1" }),
      publish: async (event) => {
        if (
          holdCancelPublish
          && event.notification.method === "thread/turnRecovery/updated"
          && event.notification.params.phase === "idle"
        ) {
          holdCancelPublish = false;
          await new Promise<void>((resolve) => {
            releasePublish = resolve;
          });
        }
      },
      log: { info: vi.fn(), warn: vi.fn() },
      now: () => now,
      random: () => 0,
      setTimer: (callback, ms) => {
        const timer = { at: now + ms, callback, cleared: false };
        timers.push(timer);
        return timer;
      },
      clearTimer: (handle) => {
        (handle as { cleared: boolean }).cleared = true;
      },
    });
    controller.start();

    const emit = (event: AgentEvent) => {
      for (const listener of listeners) void listener(event);
    };

    emit({
      backend: "codex",
      notification: {
        method: "turn/failed",
        params: {
          threadId: "t-race",
          turnId: "t1",
          turn: { id: "t1", status: "failed", error: { message: "503 Service Unavailable" } },
        },
      },
    });
    await controller.idle();
    expect(controller.readStatus("codex", "t-race")?.phase).toBe("armed");

    // Start a cancel that suspends while publishing `idle`, then queue a new turn/failed before it resumes.
    holdCancelPublish = true;
    const cancelPromise = controller.control({ backend: "codex", threadId: "t-race", action: "cancel" });
    await Promise.resolve();
    emit({
      backend: "codex",
      notification: {
        method: "turn/failed",
        params: {
          threadId: "t-race",
          turnId: "t2",
          turn: { id: "t2", status: "failed", error: { message: "503 Service Unavailable" } },
        },
      },
    });
    releasePublish();
    await cancelPromise;
    await controller.idle();

    // The thread must still be tracked, readable, controllable, and its timer cleared on dispose.
    expect(controller.readStatus("codex", "t-race")?.phase).toBe("armed");
    await controller.control({ backend: "codex", threadId: "t-race", action: "cancel" });
    expect(controller.readStatus("codex", "t-race")).toBeUndefined();
    controller.dispose();
    expect(timers.every((timer) => timer.cleared)).toBe(true);
  });

  it("does not disarm an opted-in rate-limit thread when transientErrorAutoRetry changes", async () => {
    const now = 1_700_000_000_000;
    const h = createHarness({
      settings: { rateLimitAutoContinue: false, transientErrorAutoRetry: true },
    });

    await h.emit({
      backend: "claude",
      notification: {
        method: "turn/failed",
        params: {
          threadId: "t-optin",
          turnId: "c1",
          turn: {
            id: "c1",
            status: "failed",
            error: {
              message: "Request failed.",
              rateLimitResetAt: now + 90_000,
            },
          },
        },
      },
    });
    expect(h.controller.readStatus("claude", "t-optin")?.phase).toBe("offered");

    await h.controller.control({ backend: "claude", threadId: "t-optin", action: "arm" });
    expect(h.controller.readStatus("claude", "t-optin")?.phase).toBe("armed");

    // Patching only transientErrorAutoRetry must leave the opted-in rate-limit thread armed.
    h.setSettings({ rateLimitAutoContinue: false, transientErrorAutoRetry: false });
    h.controller.observeSettingsChanged({ transientErrorAutoRetry: false });
    await h.controller.idle();
    expect(h.controller.readStatus("claude", "t-optin")?.phase).toBe("armed");
    h.controller.dispose();
  });

  it("propagates errors and keeps banner visible when manual retry-now is refused or busy", async () => {
    let mode: "busy" | "throw" = "busy";
    const h = createHarness({
      settings: { rateLimitAutoContinue: false, transientErrorAutoRetry: true },
      dispatchImpl: async () => {
        if (mode === "busy") return { status: "busy" };
        throw new Error("Model unavailable");
      },
    });

    await h.emit({
      backend: "codex",
      notification: {
        method: "turn/failed",
        params: {
          threadId: "t-retry-fail",
          turnId: "t1",
          turn: {
            id: "t1",
            status: "failed",
            error: { message: "429 Too Many Requests" },
          },
        },
      },
    });
    expect(h.controller.readStatus("codex", "t-retry-fail")?.phase).toBe("offered");

    await expect(
      h.controller.control({ backend: "codex", threadId: "t-retry-fail", action: "retry-now" }),
    ).rejects.toThrow(/busy/i);
    expect(h.controller.readStatus("codex", "t-retry-fail")?.phase).toBe("offered");

    mode = "throw";
    await expect(
      h.controller.control({ backend: "codex", threadId: "t-retry-fail", action: "retry-now" }),
    ).rejects.toThrow("Model unavailable");
    expect(h.controller.readStatus("codex", "t-retry-fail")?.phase).toBe("offered");

    h.controller.dispose();
  });

  it("never pushes an armed rate-limit continuation out when post-reset rate limits report 0% used", async () => {
    const startNow = 1_700_000_000_000;
    const rateLimits: Partial<Record<AppServerBackendKind, BackendRateLimitSummary[]>> = {
      claude: [
        { name: "5-hour limit", limitId: "five_hour", usedPercent: 100, resetAt: startNow + 60_000 },
        { name: "Weekly limit", limitId: "seven_day", usedPercent: 40, resetAt: startNow + 3 * 86_400_000 },
      ],
    };
    const h = createHarness({
      settings: { rateLimitAutoContinue: true, transientErrorAutoRetry: true },
      rateLimits,
    });

    await h.emit({
      backend: "claude",
      notification: {
        method: "turn/failed",
        params: {
          threadId: "t-reset-fresh",
          turnId: "t1",
          turn: { id: "t1", status: "failed", error: { message: "You've hit your limit" } },
        },
      },
    });
    const armedBefore = h.controller.readStatus("claude", "t-reset-fresh");
    expect(armedBefore?.phase).toBe("armed");
    expect(armedBefore?.scheduledAt).toBeDefined();

    // Window resets during the buffer before timer fires: provider emits 0% used + new 5h reset.
    const afterResetNow = h.getNow() + 61_000;
    h.setNow(afterResetNow);
    rateLimits.claude = [
      { name: "5-hour limit", limitId: "five_hour", usedPercent: 0, resetAt: afterResetNow + 5 * 3_600_000 },
      { name: "Weekly limit", limitId: "seven_day", usedPercent: 40, resetAt: afterResetNow + 3 * 86_400_000 },
    ];
    await h.emit({
      backend: "claude",
      notification: { method: "account/rateLimits/updated", params: { rateLimits: rateLimits.claude } },
    });

    const armedAfter = h.controller.readStatus("claude", "t-reset-fresh");
    expect(armedAfter?.phase).toBe("armed");
    expect(armedAfter?.scheduledAt).toBe(armedBefore?.scheduledAt);
    h.controller.dispose();
  });

  it("coalesces burst rate-limit updates to O(T) work instead of O(T x E) fanout", async () => {
    const now = 1_700_000_000_000;
    let rateLimits: BackendRateLimitSummary[] = [];
    let modelLookups = 0;
    let publishes = 0;
    let listener: ((event: AgentEvent) => void | Promise<void>) | undefined;

    const controller = new ThreadTurnRecoveryController({
      onEvent: (fn) => {
        listener = fn;
        return () => undefined;
      },
      resolveSettings: () => ({ rateLimitAutoContinue: false, transientErrorAutoRetry: true }),
      resolveBackendRateLimits: () => rateLimits,
      resolveThreadModel: async () => {
        modelLookups += 1;
        return undefined;
      },
      resolveThreadContext: async () => ({ turnRunning: false }),
      dispatchRecovery: async () => ({ status: "started", turnId: "t-rec" }),
      publish: async () => {
        publishes += 1;
      },
      log: { info: () => undefined, warn: () => undefined },
      now: () => now,
      random: () => 0.5,
    });
    controller.start();

    const threadCount = 20;
    for (let i = 0; i < threadCount; i++) {
      listener?.({
        backend: "claude",
        notification: {
          method: "turn/failed",
          params: {
            threadId: `th-${i}`,
            turnId: "t1",
            turn: { id: "t1", status: "failed", error: { message: "You've hit your limit" } },
          },
        },
      });
    }
    await controller.idle();
    modelLookups = 0;
    publishes = 0;

    // Burst 40 depleted rate-limit updates synchronously across 20 rate-limited threads.
    for (let e = 0; e < 40; e++) {
      rateLimits = [
        { name: "5-hour limit", limitId: "five_hour", usedPercent: 100, resetAt: now + 3_600_000 + e * 10_000 },
      ];
      listener?.({
        backend: "claude",
        notification: { method: "account/rateLimits/updated", params: { rateLimits } },
      });
    }
    await controller.idle();

    expect(modelLookups).toBe(0);
    expect(publishes).toBeLessThanOrEqual(threadCount);
    controller.dispose();
  });

  it("propagates refusal errors and keeps banner offered when arming past reset fails immediately", async () => {
    const h = createHarness({
      settings: { rateLimitAutoContinue: false, transientErrorAutoRetry: true },
      dispatchImpl: async () => {
        throw new Error("Automation disabled by provider policy");
      },
    });

    await h.emit({
      backend: "claude",
      notification: {
        method: "turn/failed",
        params: {
          threadId: "t-arm-refuse",
          turnId: "t1",
          turn: {
            id: "t1",
            status: "failed",
            error: { message: "Rate limit", rateLimitResetAt: h.getNow() + 30_000 },
          },
        },
      },
    });
    expect(h.controller.readStatus("claude", "t-arm-refuse")?.phase).toBe("offered");

    // Advance past scheduled reset so clicking Auto-continue dispatches immediately.
    h.setNow(h.getNow() + 120_000);
    await expect(
      h.controller.control({ backend: "claude", threadId: "t-arm-refuse", action: "arm" }),
    ).rejects.toThrow("Automation disabled by provider policy");
    expect(h.controller.readStatus("claude", "t-arm-refuse")?.phase).toBe("offered");
    h.controller.dispose();
  });
});
