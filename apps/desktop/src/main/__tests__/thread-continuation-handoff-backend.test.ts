import type { CausalMessagingContext } from "@pwragent/shared/messaging-causal-context";
import { describe, expect, it, vi } from "vitest";
import type { AppServerThreadMessage, AppServerThreadMessageOrigin } from "@pwragent/shared/contracts/normalized-app-server";
import {
  THREAD_HANDOFF_SUMMARY_PROMPT,
  THREAD_HANDOFF_WRAP_UP_STEER_TEXT,
} from "@pwragent/shared/thread-handoff-continuation";
import {
  createContinuationHandoffBackend,
  type ContinuationHandoffRegistry,
} from "../federation/thread-continuation-handoff-backend";

/**
 * A registry whose turns end when the test says so. `respond` is what the
 * agent writes when its turn ends; undefined means the turn never ends.
 */
function harness(options: { running?: boolean; respond?: string | undefined; steerRespond?: string } = {}) {
  const messages: AppServerThreadMessage[] = [
    { id: "u1", role: "user", text: "Fix the flaky queue test" },
    { id: "a1", role: "assistant", text: "Looking at queue.ts" },
  ];
  let clock = 0;
  let occupied = options.running ?? false;
  let pendingReply: string | undefined;
  const finishTurn = () => {
    if (pendingReply !== undefined) {
      messages.push({ id: `a${messages.length + 1}`, role: "assistant", text: pendingReply });
      pendingReply = undefined;
      occupied = false;
    }
  };
  const registry = {
    withThreadHandoff: vi.fn(),
    resolveHandoffSourceCwd: vi.fn(async () => undefined),
    readThread: vi.fn(async () => ({ replay: { entries: [], messages: [...messages], pagination: { supportsPagination: false, hasPreviousPage: false } } })),
    getCachedThreadSummary: vi.fn(() => ({ title: "Fix flaky queue test" })),
    getActiveTurnForThread: vi.fn(() => occupied ? { backend: "codex", threadId: "t", turnId: "turn-1" } : undefined),
    steerTurn: vi.fn(async () => {
      if (options.steerRespond !== undefined) pendingReply = options.steerRespond;
      return {};
    }),
    interruptTurn: vi.fn(async () => {
      occupied = false;
      pendingReply = undefined;
      return {};
    }),
    startTurn: vi.fn(async () => {
      occupied = true;
      pendingReply = options.respond;
      return { backend: "codex", threadId: "t", turnId: "turn-2" };
    }),
    waitForThreadTurnsToEnd: vi.fn(async (_thread: unknown, timeoutMs: number) => {
      finishTurn();
      if (occupied) {
        clock += timeoutMs;
        return "deadline" as const;
      }
      return "ended" as const;
    }),
    isThreadTurnOccupied: vi.fn(() => occupied),
    continuationMessageOrigin: vi.fn(async (notice: AppServerThreadMessageOrigin) => notice),
    registeredWorkContext: vi.fn(async (): Promise<CausalMessagingContext> => ({})),
    listBackends: vi.fn(async () => ({ backends: [{ kind: "codex", available: true }, { kind: "claude", available: false }] })),
    startThread: vi.fn(async () => ({ backend: "claude", threadId: "new-thread", executionMode: "default" })),
    renameThread: vi.fn(async () => ({})),
    setThreadLock: vi.fn(async () => ({})),
  };
  const settle = vi.fn(async () => ({ backend: "codex" as const, threadId: "t", settledAt: 1 }));
  const backend = createContinuationHandoffBackend({
    registry: () => registry as unknown as ContinuationHandoffRegistry,
    settle,
    historyDigest: (replay) => String(replay.messages.length),
    now: () => clock,
    sleep: async () => {},
  });
  return { backend, registry, settle };
}

const summarize = (backend: ReturnType<typeof harness>["backend"], params: Partial<Parameters<ReturnType<typeof harness>["backend"]["summarize"]>[0]> = {}) => {
  const states: string[] = [];
  return {
    states,
    result: backend.summarize({
      backend: "codex", threadId: "t", handoffId: "h", mode: "agent", runningPolicy: "wrap_up",
      onState: (state) => states.push(state), ...params,
    }),
  };
};

describe("continuation handoff backend", () => {
  it("reports whoever the thread last acted for, and starts the moved thread for them", async () => {
    const { backend, registry } = harness();
    expect(await backend.readHandoffSource("codex", "t")).not.toHaveProperty("requestedBy");
    const requestedBy = { causalMessagingSource: { ownerId: "owner", requestId: "request" } };
    registry.registeredWorkContext.mockResolvedValue(requestedBy);
    expect(await backend.readHandoffSource("codex", "t")).toMatchObject({ requestedBy });
    const messageOrigin = { kind: "pwragent" as const, ...requestedBy };
    await backend.startContinuation({ handoffId: "h", backend: "codex", cwd: "/repo", prompt: "Continue", messageOrigin });
    expect(registry.startTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageOrigin }));
  });

  it("waits past two minutes for an operator's Wait, until Stop Now sends a digest", async () => {
    const { backend, registry } = harness({ running: true });
    const stopNow = new EventTarget();
    let waitedMs = 0;
    registry.waitForThreadTurnsToEnd.mockImplementation(async (_thread: unknown, timeoutMs: number) => {
      waitedMs += timeoutMs;
      // Ten minutes in, the operator presses Stop Now.
      if (waitedMs >= 600_000) stopNow.dispatchEvent(new Event("stop-now"));
      return registry.isThreadTurnOccupied() ? "deadline" as const : "ended" as const;
    });
    const { result, states } = summarize(backend, { runningPolicy: "wait", stopNow });
    const value = await result;
    expect(waitedMs).toBeGreaterThanOrEqual(600_000);
    expect(registry.interruptTurn).toHaveBeenCalledTimes(1);
    expect(registry.startTurn).not.toHaveBeenCalled();
    expect(value).toMatchObject({ source: "digest", warnings: ["Stopped the running turn and sent a transcript digest."] });
    expect(states).toEqual(["wait", "digest"]);
  });

  it("keeps a bulk move's wait bounded: without Stop Now it stops the turn at the deadline", async () => {
    const { backend, registry } = harness({ running: true, respond: "## Goal\nAfter" });
    const { result } = summarize(backend, { runningPolicy: "wait" });
    const value = await result;
    expect(registry.interruptTurn).toHaveBeenCalled();
    expect(value.warnings[0]).toBe("The running turn was stopped after 2 minutes so the thread could move.");
  });

  it("discards a summary turn that Stop Now interrupts", async () => {
    const { backend, registry } = harness({ respond: undefined });
    const stopNow = new EventTarget();
    registry.startTurn.mockImplementation(async () => {
      queueMicrotask(() => stopNow.dispatchEvent(new Event("stop-now")));
      return { backend: "codex", threadId: "t", turnId: "turn-2" };
    });
    const { result } = summarize(backend, { stopNow });
    await expect(result).resolves.toMatchObject({ source: "digest", warnings: ["Stopped the running turn and sent a transcript digest."] });
  });

  it("asks an idle thread's agent for its summary in a labelled turn", async () => {
    const { backend, registry } = harness({ respond: "## Goal\nShip it" });
    const { result, states } = summarize(backend);
    await expect(result).resolves.toEqual({ summary: "## Goal\nShip it", source: "agent", warnings: [] });
    expect(registry.startTurn).toHaveBeenCalledWith(expect.objectContaining({
      input: [{ type: "text", text: THREAD_HANDOFF_SUMMARY_PROMPT }],
      messageOrigin: { kind: "pwragent", systemReason: "thread-handoff" },
    }));
    expect(states).toEqual(["agent"]);
  });

  it("falls back to a digest when the summary turn never finishes, and stops it", async () => {
    const { backend, registry } = harness({ respond: undefined });
    const { result, states } = summarize(backend);
    const value = await result;
    expect(value.source).toBe("digest");
    expect(value.summary).toContain("Fix the flaky queue test");
    expect(value.warnings).toEqual(["Used a transcript digest: the agent did not finish its summary in time."]);
    expect(registry.interruptTurn).toHaveBeenCalled();
    expect(states).toEqual(["agent", "digest"]);
  });

  it("steers a running Codex turn to wrap up and uses its reply, without a second turn", async () => {
    const { backend, registry } = harness({ running: true, steerRespond: "## Goal\nWrapped" });
    const { result, states } = summarize(backend);
    await expect(result).resolves.toMatchObject({ summary: "## Goal\nWrapped", source: "agent" });
    expect(registry.steerTurn).toHaveBeenCalledWith(expect.objectContaining({
      expectedTurnId: "turn-1",
      input: [{ type: "text", text: THREAD_HANDOFF_WRAP_UP_STEER_TEXT }],
    }), { kind: "pwragent", systemReason: "thread-handoff" });
    expect(registry.startTurn).not.toHaveBeenCalled();
    expect(states).toEqual(["wrap_up"]);
  });

  it("never steers an ACP turn; it waits, then stops it at the deadline", async () => {
    const { backend, registry } = harness({ running: true, respond: "## Goal\nAfter" });
    const { result, states } = summarize(backend, { backend: "acp:antigravity" });
    const value = await result;
    expect(registry.steerTurn).not.toHaveBeenCalled();
    expect(value.warnings[0]).toBe("The running turn was stopped after 2 minutes so the thread could move.");
    expect(value.summary).toBe("## Goal\nAfter");
    expect(states).toEqual(["wait", "agent"]);
  });

  it("builds a digest with no model call in digest mode", async () => {
    const { backend, registry } = harness();
    const { result } = summarize(backend, { mode: "digest" });
    await expect(result).resolves.toMatchObject({ source: "digest", warnings: [] });
    expect(registry.startTurn).not.toHaveBeenCalled();
  });

  it("lists only backends that are set up", async () => {
    const { backend } = harness();
    await expect(backend.listContinuationBackends()).resolves.toEqual(["codex"]);
  });

  it("starts the continuation with its first turn keyed to the handoff", async () => {
    const { backend, registry } = harness();
    const started = await backend.startContinuation({
      handoffId: "h1", backend: "claude", cwd: "/w/repo-wt", model: "opus", title: "Fix",
      importedWorktree: { repositoryPath: "/w/repo", worktreePath: "/w/repo-wt" }, prompt: "Take it over",
    });
    expect(started).toEqual({ threadId: "new-thread", warnings: [] });
    expect(registry.startThread).toHaveBeenCalledWith(expect.objectContaining({
      backend: "claude", cwd: "/w/repo-wt", workMode: "local", model: "opus",
      linkedDirectories: [expect.objectContaining({ path: expect.any(String) })],
    }));
    expect(registry.startTurn).toHaveBeenCalledWith(expect.objectContaining({
      threadId: "new-thread", clientUserMessageId: "handoff:h1", input: [{ type: "text", text: "Take it over" }],
    }));
  });

  it("keeps the continuation when its first turn fails, with a warning", async () => {
    const { backend, registry } = harness();
    registry.startTurn.mockRejectedValueOnce(new Error("rate limited"));
    const started = await backend.startContinuation({ handoffId: "h", backend: "codex", cwd: "/w", prompt: "p" });
    expect(started.warnings).toEqual(["The thread opened, but its first turn did not start: rate limited"]);
  });

  it("locks a moved thread with its continuation, then settles it", async () => {
    const { backend, registry, settle } = harness();
    const continuation = { instanceId: "pwr_studio", backend: "claude" as const, threadId: "n", handoffId: "h", instanceLabel: "Studio", title: "Fix", movedAt: 5 };
    await backend.lockMovedThread({ backend: "codex", threadId: "t", continuation });
    expect(registry.setThreadLock).toHaveBeenCalledWith(
      { backend: "codex", threadId: "t", locked: true, note: "Moved to Studio. Continue in “Fix” there.", continuation },
      { source: "handoff" },
    );
    expect(settle).toHaveBeenCalledWith({ backend: "codex", threadId: "t", settled: true });
    expect(registry.setThreadLock.mock.invocationCallOrder[0]).toBeLessThan(settle.mock.invocationCallOrder[0]!);
  });

  it("falls through to a dedicated summary turn when a steered turn ends with a non-summary reply", async () => {
    const { backend, registry } = harness({
      running: true,
      steerRespond: "Tests pass.",
      respond: "## Goal\nFinish queue refactor",
    });
    const { result, states } = summarize(backend);
    await expect(result).resolves.toMatchObject({ summary: "## Goal\nFinish queue refactor", source: "agent" });
    expect(registry.steerTurn).toHaveBeenCalledTimes(1);
    expect(registry.startTurn).toHaveBeenCalledTimes(1);
    expect(states).toEqual(["wrap_up", "agent"]);
  });

  it("aborts immediately while waiting for an active turn instead of blocking for the poll interval", async () => {
    const { backend, registry } = harness({ running: true });
    registry.waitForThreadTurnsToEnd.mockImplementation(() => new Promise(() => undefined));
    const controller = new AbortController();
    const pending = backend.summarize({
      backend: "codex", threadId: "t", handoffId: "h1", mode: "agent", runningPolicy: "wait",
      signal: controller.signal, onState: () => undefined,
    });
    await Promise.resolve();
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(registry.interruptTurn).not.toHaveBeenCalled();
  });

  it("still resolves lockMovedThread when locking succeeds and settle throws", async () => {
    const { backend, registry, settle } = harness();
    settle.mockRejectedValueOnce(new Error("sqlite busy"));
    const continuation = { instanceId: "pwr_studio", backend: "claude" as const, threadId: "n", handoffId: "h", instanceLabel: "Studio", title: "Fix", movedAt: 5 };
    await expect(backend.lockMovedThread({ backend: "codex", threadId: "t", continuation })).resolves.toBeUndefined();
    expect(registry.setThreadLock).toHaveBeenCalledTimes(1);
  });

  it("bounds Stop Now on Wait even when interruptTurn fails and the turn stays occupied", async () => {
    const { backend, registry } = harness({ running: true });
    const stopNow = new EventTarget();
    let waitedMs = 0;
    const defaultWait = registry.waitForThreadTurnsToEnd.getMockImplementation()!;
    registry.interruptTurn.mockRejectedValueOnce(new Error("backend refused interrupt"));
    registry.waitForThreadTurnsToEnd.mockImplementation(async (thread: unknown, timeoutMs: number) => {
      waitedMs += timeoutMs;
      if (waitedMs === 5_000) stopNow.dispatchEvent(new Event("stop-now"));
      return await defaultWait(thread, timeoutMs);
    });
    const { result, states } = summarize(backend, { runningPolicy: "wait", stopNow });
    const value = await result;
    expect(registry.interruptTurn).toHaveBeenCalledTimes(1);
    expect(registry.startTurn).not.toHaveBeenCalled();
    expect(value).toMatchObject({ source: "digest", warnings: ["Stopped the running turn and sent a transcript digest."] });
    expect(states).toEqual(["wait", "digest"]);
    // 5s initial wait + at most 15s HANDOFF_STOP_GRACE_MS (never an unbounded loop).
    expect(waitedMs).toBeLessThanOrEqual(25_000);
  });

  it("rejects with AbortError immediately when cancelled during stop() grace wait", async () => {
    // Shrunk MBT counterexample (seed 1049814762): aborting while stop() waits for an
    // uninterruptible summary turn must reject immediately instead of burning 15s and returning a digest.
    const { backend, registry } = harness({ respond: undefined });
    const controller = new AbortController();
    let stopWaitMs = 0;
    let interrupted = false;
    const defaultWait = registry.waitForThreadTurnsToEnd.getMockImplementation()!;
    registry.interruptTurn.mockImplementationOnce(async () => {
      interrupted = true;
      return {};
    });
    registry.waitForThreadTurnsToEnd.mockImplementation(async (thread: unknown, timeoutMs: number) => {
      if (interrupted) {
        stopWaitMs += timeoutMs;
        controller.abort();
        return await new Promise(() => undefined);
      }
      return await defaultWait(thread, timeoutMs);
    });
    const { result } = summarize(backend, { signal: controller.signal });
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(stopWaitMs).toBeLessThanOrEqual(5_000);
  });

  it("keeps ACP wrap_up bounded at 2 minutes even when Stop Now is wired", async () => {
    // Shrunk MBT counterexample (seed 1223697532): downgrading wrap_up to wait for an
    // unsteerable ACP backend must not inherit Wait's infinite deadline.
    const { backend, registry } = harness({ running: true, respond: "## Goal\nAfter" });
    const stopNow = new EventTarget();
    let waitedMs = 0;
    const defaultWait = registry.waitForThreadTurnsToEnd.getMockImplementation()!;
    registry.waitForThreadTurnsToEnd.mockImplementation(async (thread: unknown, timeoutMs: number) => {
      waitedMs += timeoutMs;
      if (waitedMs > 300_000) throw new Error("unbounded wait");
      return await defaultWait(thread, timeoutMs);
    });
    const { result, states } = summarize(backend, { backend: "acp:antigravity", runningPolicy: "wrap_up", stopNow });
    const value = await result;
    expect(registry.steerTurn).not.toHaveBeenCalled();
    expect(registry.interruptTurn).toHaveBeenCalledTimes(1);
    expect(value.warnings[0]).toBe("The running turn was stopped after 2 minutes so the thread could move.");
    expect(states).toEqual(["wait", "agent"]);
  });

  it("never returns source agent when Stop Now arrives during post-steer reply read", async () => {
    const { backend, registry } = harness({ running: true, steerRespond: "## Goal\nSteered" });
    const stopNow = new EventTarget();
    let reads = 0;
    const defaultRead = registry.readThread.getMockImplementation()!;
    registry.readThread.mockImplementation(async () => {
      reads += 1;
      if (reads === 2) stopNow.dispatchEvent(new Event("stop-now"));
      return await defaultRead();
    });
    const { result } = summarize(backend, { runningPolicy: "wrap_up", stopNow });
    const value = await result;
    expect(value.source).toBe("digest");
    expect(value.warnings).toContain("Stopped the running turn and sent a transcript digest.");
  });
});
