import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { ThreadEvacuationSnapshot } from "@pwragent/shared/contracts/thread-instance-handoff";
import { ThreadEvacuationService, type ThreadEvacuationDependencies } from "../federation/thread-evacuation-service";

async function ticks(count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) await Promise.resolve();
}

type Plan = { summaryTicks: number; sendTicks: number; summaryFails: boolean; sendFails: boolean };

function harness(plans: Plan[], limits = { summary: 4, transfer: 2 }) {
  let id = 0;
  const active = { summary: 0, transfer: 0, maxSummary: 0, maxTransfer: 0 };
  const updates: ThreadEvacuationSnapshot[] = [];
  const plan = (threadId: string) => plans[Number(threadId.slice(1))]!;
  const deps: ThreadEvacuationDependencies = {
    newId: () => `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`,
    now: () => 1,
    summaryConcurrency: limits.summary,
    transferConcurrency: limits.transfer,
    onUpdate: (snapshot) => updates.push(snapshot),
    summarize: vi.fn(async ({ threadId }) => {
      active.summary += 1;
      active.maxSummary = Math.max(active.maxSummary, active.summary);
      try {
        await ticks(plan(threadId).summaryTicks);
        if (plan(threadId).summaryFails) throw new Error("summary failed");
        return { summary: `summary of ${threadId}`, source: "agent" as const, warnings: [] };
      } finally {
        active.summary -= 1;
      }
    }),
    send: vi.fn(async (request, options) => {
      active.transfer += 1;
      active.maxTransfer = Math.max(active.maxTransfer, active.transfer);
      try {
        await ticks(plan(request.sourceThreadId).sendTicks);
        options.signal?.throwIfAborted();
        if (plan(request.sourceThreadId).sendFails) throw new Error("Studio can't reach commit 3f9a1c2.");
        return {
          handoffId: request.handoffId!, sourceThreadId: request.sourceThreadId, instanceId: "pwr_studio",
          backend: "codex" as const, threadId: `moved-${request.sourceThreadId}`, directoryPath: "/w",
          sourceArchived: false, sourceLocked: true, warnings: [],
        };
      } finally {
        active.transfer -= 1;
      }
    }),
  };
  const service = new ThreadEvacuationService(deps);
  const start = (overrides: { defaults?: object } = {}) => service.start({
    targetInstanceId: "pwr_studio", targetLabel: "Studio", quitWhenDone: true,
    defaults: { summaryMode: "agent", ...overrides.defaults },
    threads: plans.map((_, index) => ({ backend: "codex" as const, threadId: `t${index}` })),
  });
  const settled = async () => {
    for (let index = 0; index < 10_000 && service.snapshot()?.phase === "running"; index += 1) await Promise.resolve();
    return service.snapshot()!;
  };
  return { service, deps, active, updates, start, settled };
}

const planArbitrary = fc.record({
  summaryTicks: fc.nat({ max: 6 }),
  sendTicks: fc.nat({ max: 6 }),
  summaryFails: fc.boolean(),
  sendFails: fc.boolean(),
});

describe("ThreadEvacuationService", () => {
  it("settles every thread as its own move would, within the concurrency bounds", async () => {
    await fc.assert(fc.asyncProperty(fc.array(planArbitrary, { minLength: 1, maxLength: 9 }), async (plans) => {
      const { active, start, settled } = harness(plans);
      start();
      const snapshot = await settled();
      const expected = plans.map((plan) => plan.summaryFails || plan.sendFails ? "failed" : "moved");
      expect(snapshot.threads.map((thread) => thread.status)).toEqual(expected);
      expect(snapshot.phase).toBe(expected.includes("failed") ? "partial" : "done");
      expect(active.maxSummary).toBeLessThanOrEqual(4);
      expect(active.maxTransfer).toBeLessThanOrEqual(2);
      for (const thread of snapshot.threads) {
        if (thread.status === "failed") expect(thread.error).toBeTruthy();
        if (thread.status === "moved") expect(thread.result?.threadId).toBe(`moved-${thread.threadId}`);
      }
    }));
  });

  it("never runs a third transfer when a slot frees as a newcomer arrives", async () => {
    // Counterexample the property found: the woken waiter and a newcomer both took one freed slot.
    const plans = [
      { summaryTicks: 0, sendTicks: 2, summaryFails: false, sendFails: false },
      { summaryTicks: 5, sendTicks: 0, summaryFails: false, sendFails: false },
      { summaryTicks: 0, sendTicks: 5, summaryFails: false, sendFails: false },
      { summaryTicks: 0, sendTicks: 0, summaryFails: false, sendFails: false },
    ];
    const { active, start, settled } = harness(plans);
    start();
    await settled();
    expect(active.maxTransfer).toBeLessThanOrEqual(2);
  });

  it("moves each thread with its own summary and the run's defaults", async () => {
    const plans = [{ summaryTicks: 0, sendTicks: 0, summaryFails: false, sendFails: false }];
    const { deps, start, settled } = harness(plans);
    start({ defaults: { backend: "claude", model: "opus" } });
    await settled();
    expect(deps.send).toHaveBeenCalledWith(
      expect.objectContaining({ operation: "move", sourceThreadId: "t0", continuation: { summaryMode: "agent", backend: "claude", model: "opus" } }),
      expect.objectContaining({ summary: { summary: "summary of t0", source: "agent", warnings: [] } }),
    );
  });

  it("cancels what has not moved and keeps what has", async () => {
    const plans = [
      { summaryTicks: 0, sendTicks: 0, summaryFails: false, sendFails: false },
      { summaryTicks: 50, sendTicks: 0, summaryFails: false, sendFails: false },
    ];
    const { service, start, settled } = harness(plans);
    const { evacuationId } = start();
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
    expect(service.snapshot()!.threads[0]!.status).toBe("moved");
    service.cancel(evacuationId);
    const snapshot = await settled();
    expect(snapshot.threads.map((thread) => thread.status)).toEqual(["moved", "cancelled"]);
    expect(snapshot.phase).toBe("cancelled");
  });

  it("retries only failed threads, refreshing summaries after releasing their move holds", async () => {
    const plans = [
      { summaryTicks: 0, sendTicks: 0, summaryFails: false, sendFails: false },
      { summaryTicks: 0, sendTicks: 0, summaryFails: false, sendFails: true },
    ];
    const { service, deps, start, settled } = harness(plans);
    const { evacuationId } = start();
    const first = await settled();
    expect(first.phase).toBe("partial");
    const failedHandoff = first.threads[1]!.handoffId;
    plans[1]!.sendFails = false;
    service.retryFailed(evacuationId);
    const second = await settled();
    expect(second.phase).toBe("done");
    expect(second.threads[1]!.handoffId).not.toBe(failedHandoff);
    expect(deps.summarize).toHaveBeenCalledTimes(3);
    expect(deps.send).toHaveBeenCalledTimes(3);
  });

  it("refuses a second run while one is running, and an empty selection", () => {
    const plans = [{ summaryTicks: 5, sendTicks: 5, summaryFails: false, sendFails: false }];
    const { service, start } = harness(plans);
    start();
    expect(() => start()).toThrow("A move to another machine is already running.");
    expect(() => service.start({ targetInstanceId: "x", threads: [], defaults: {}, quitWhenDone: false }))
      .toThrow();
  });

  it("keeps phase running until an aborted summary settles and ignores late progress", async () => {
    let releaseSummary!: () => void;
    let capturedOnState!: (state: "wrap_up" | "wait" | "agent" | "digest") => void;
    const service = new ThreadEvacuationService({
      newId: (() => {
        let n = 0;
        return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
      })(),
      onUpdate: () => undefined,
      summarize: async ({ signal, onState }) => {
        capturedOnState = onState;
        await new Promise<void>((resolve) => {
          releaseSummary = resolve;
        });
        signal.throwIfAborted();
        return { summary: "done", source: "agent", warnings: [] };
      },
      send: vi.fn(),
    });
    const started = service.start({
      targetInstanceId: "pwr_studio", quitWhenDone: false, defaults: { summaryMode: "agent" },
      threads: [{ backend: "codex", threadId: "t0" }],
    });
    await ticks(3);
    expect(service.snapshot()!.threads[0]!.status).toBe("summarizing");
    service.cancel(started.evacuationId);
    // Summary cleanup is still running: phase remains running and a second start is refused.
    expect(service.snapshot()!.phase).toBe("running");
    expect(() => service.start({
      targetInstanceId: "pwr_studio", quitWhenDone: false, defaults: { summaryMode: "agent" },
      threads: [{ backend: "codex", threadId: "t0" }],
    })).toThrow("A move to another machine is already running.");
    releaseSummary();
    for (let index = 0; index < 20 && service.snapshot()!.phase === "running"; index += 1) await Promise.resolve();
    expect(service.snapshot()!.phase).toBe("cancelled");
    expect(service.snapshot()!.threads[0]!.status).toBe("cancelled");
    // Late onState callbacks after settlement must not write progress back.
    capturedOnState("digest");
    expect(service.snapshot()!.threads[0]!.progress).toBeUndefined();
  });

  it("records a failed uncancelable transfer as failed (retryable) rather than cancelled", async () => {
    let failTransfer!: (error: Error) => void;
    let attempt = 0;
    const service = new ThreadEvacuationService({
      newId: (() => {
        let n = 0;
        return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
      })(),
      onUpdate: () => undefined,
      summarize: async () => ({ summary: "brief", source: "agent", warnings: [] }),
      send: async (request, options) => {
        attempt += 1;
        if (attempt === 1) {
          options.onProgress?.({
            handoffId: request.handoffId!, sourceThreadId: request.sourceThreadId,
            phase: "import", link: "connected", cancelable: false, transport: "resumable",
          });
          await new Promise<void>((_resolve, reject) => {
            failTransfer = reject;
          });
        }
        return {
          handoffId: request.handoffId!, sourceThreadId: request.sourceThreadId, instanceId: "pwr_studio",
          backend: "codex", threadId: "moved-t0", directoryPath: "/w",
          sourceArchived: false, sourceLocked: true, warnings: [],
        };
      },
    });
    const started = service.start({
      targetInstanceId: "pwr_studio", quitWhenDone: false, defaults: { summaryMode: "agent" },
      threads: [{ backend: "codex", threadId: "t0" }],
    });
    await ticks(5);
    service.cancel(started.evacuationId);
    failTransfer(new Error("Receiver disk full"));
    for (let index = 0; index < 20 && service.snapshot()!.phase === "running"; index += 1) await Promise.resolve();
    const afterFailure = service.snapshot()!;
    expect(afterFailure.phase).toBe("partial");
    expect(afterFailure.threads[0]!.status).toBe("failed");
    expect(afterFailure.threads[0]!.error).toBe("Receiver disk full");
    service.retryFailed(started.evacuationId);
    for (let index = 0; index < 20 && service.snapshot()!.phase === "running"; index += 1) await Promise.resolve();
    expect(service.snapshot()!.phase).toBe("done");
    expect(service.snapshot()!.threads[0]!.status).toBe("moved");
  });

  it("never settles as done after retryFailed when another thread was cancelled", async () => {
    // Shrunk MBT counterexample: t1 fails summary, cancel() marks t0 cancelled,
    // retryFailed() moves t1 -> final statuses ["cancelled", "moved"] must settle
    // as "cancelled" (not "done"), so auto-quit never fires with unmoved threads.
    let releaseSummary0!: () => void;
    let failT1 = true;
    const service = new ThreadEvacuationService({
      newId: (() => {
        let n = 0;
        return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
      })(),
      onUpdate: () => undefined,
      summarize: async ({ threadId, signal }) => {
        if (threadId === "t1" && failT1) throw new Error("summary failed");
        if (threadId === "t0") {
          await new Promise<void>((resolve) => {
            releaseSummary0 = resolve;
          });
          signal.throwIfAborted();
        }
        return { summary: `summary ${threadId}`, source: "agent", warnings: [] };
      },
      send: async (request) => ({
        handoffId: request.handoffId!, sourceThreadId: request.sourceThreadId, instanceId: "pwr_studio",
        backend: "codex", threadId: `moved-${request.sourceThreadId}`, directoryPath: "/w",
        sourceArchived: false, sourceLocked: true, warnings: [],
      }),
    });
    const started = service.start({
      targetInstanceId: "pwr_studio", quitWhenDone: true, defaults: { summaryMode: "agent" },
      threads: [
        { backend: "codex", threadId: "t0" },
        { backend: "codex", threadId: "t1" },
      ],
    });
    await ticks(5);
    expect(service.snapshot()!.threads[1]!.status).toBe("failed");
    service.cancel(started.evacuationId);
    releaseSummary0();
    for (let index = 0; index < 20 && service.snapshot()!.phase === "running"; index += 1) await Promise.resolve();
    expect(service.snapshot()!.phase).toBe("partial");
    expect(service.snapshot()!.threads.map((thread) => thread.status)).toEqual(["cancelled", "failed"]);

    failT1 = false;
    service.retryFailed(started.evacuationId);
    for (let index = 0; index < 20 && service.snapshot()!.phase === "running"; index += 1) await Promise.resolve();
    const final = service.snapshot()!;
    expect(final.threads.map((thread) => thread.status)).toEqual(["cancelled", "moved"]);
    expect(final.phase).toBe("cancelled");
  });

  it("throttles in-phase byte progress updates so snapshot cloning does not scale with chunk count", async () => {
    const measure = async (chunks: number): Promise<number> => {
      let updates = 0;
      let id = 0;
      const service = new ThreadEvacuationService({
        newId: () => `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`,
        now: () => 1,
        progressThrottleMs: 250,
        onUpdate: () => {
          updates += 1;
        },
        summarize: async ({ threadId }) => ({ summary: `s ${threadId}`, source: "agent", warnings: [] }),
        send: async (request, options) => {
          for (let index = 1; index <= chunks; index += 1) {
            options.onProgress?.({
              handoffId: request.handoffId!, sourceThreadId: request.sourceThreadId,
              phase: "send", bytesCommitted: index * 65_536, bytesSent: index * 65_536, bytesTotal: chunks * 65_536,
              link: "connected", cancelable: true, transport: "resumable",
            });
          }
          return {
            handoffId: request.handoffId!, sourceThreadId: request.sourceThreadId, instanceId: "pwr_studio",
            backend: "codex", threadId: `moved-${request.sourceThreadId}`, directoryPath: "/w",
            sourceArchived: false, sourceLocked: true, warnings: [],
          };
        },
      });
      service.start({
        targetInstanceId: "pwr_studio", quitWhenDone: false, defaults: { summaryMode: "agent" },
        threads: Array.from({ length: 10 }, (_, index) => ({ backend: "codex" as const, threadId: `t${index}` })),
      });
      for (let index = 0; index < 500 && service.snapshot()!.phase === "running"; index += 1) await Promise.resolve();
      service.dispose();
      return updates;
    };
    const small = await measure(10);
    const large = await measure(200);
    expect(large).toBe(small);
  });

  // Rule: from the moment a thread's summary is written until its transfer
  // settles, every turn that arrives is refused, so nothing the summary does
  // not describe happens before the move. A cancel releases a summarized
  // thread that has not started transferring. When the run ends, no thread
  // is still held. Turns arrive as their own tasks (IPC, queue drains,
  // messaging), modelled here as macrotasks between the service's steps.
  it("holds every summarized thread against turns until its transfer settles (model)", async () => {
    const macrotask = () => new Promise<void>((resolve) => setImmediate(resolve));
    await fc.assert(fc.asyncProperty(
      fc.array(planArbitrary, { minLength: 1, maxLength: 5 }),
      fc.array(fc.record({ thread: fc.nat({ max: 4 }), afterTasks: fc.nat({ max: 8 }) }), { maxLength: 10 }),
      fc.option(fc.nat({ max: 6 }), { nil: undefined }),
      async (plans, attempts, cancelAfterTasks) => {
        const held = new Set<string>();
        const written = new Set<string>();
        const transferring = new Set<string>();
        const released = new Set<string>();
        const violations: string[] = [];
        let cancelled = false;
        let id = 0;
        const plan = (threadId: string) => plans[Number(threadId.slice(1))]!;
        // A cancel releases every thread that has not reached its transfer,
        // including one whose summary lands after the cancel.
        const shouldHold = (threadId: string) => written.has(threadId) && !released.has(threadId)
          && !(cancelled && !transferring.has(threadId));
        const service = new ThreadEvacuationService({
          newId: () => `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`,
          now: () => 1,
          onUpdate: () => {},
          hold: ({ threadId, machine }) => {
            if (machine !== "Studio") violations.push(`hold named ${machine}`);
            held.add(threadId);
            return () => {
              held.delete(threadId);
            };
          },
          summarize: async ({ threadId }) => {
            for (let index = 0; index < plan(threadId).summaryTicks; index += 1) await macrotask();
            if (plan(threadId).summaryFails) throw new Error("summary failed");
            written.add(threadId);
            return { summary: `summary of ${threadId}`, source: "agent" as const, warnings: [] };
          },
          send: async (request, options) => {
            const threadId = request.sourceThreadId;
            transferring.add(threadId);
            if (!held.has(threadId)) violations.push(`${threadId} packaged without a hold`);
            try {
              for (let index = 0; index < plan(threadId).sendTicks; index += 1) await macrotask();
              options.signal?.throwIfAborted();
              if (plan(threadId).sendFails) throw new Error("send failed");
              return {
                handoffId: request.handoffId!, sourceThreadId: threadId, instanceId: "pwr_studio",
                backend: "codex" as const, threadId: `moved-${threadId}`, directoryPath: "/w",
                sourceArchived: false, sourceLocked: true, warnings: [],
              };
            } finally {
              released.add(threadId);
            }
          },
        });
        const { evacuationId } = service.start({
          targetInstanceId: "pwr_studio", targetLabel: "Studio", quitWhenDone: false,
          defaults: { summaryMode: "agent" },
          threads: plans.map((_, index) => ({ backend: "codex" as const, threadId: `t${index}` })),
        });
        const turnAttempts = attempts.map(async ({ thread, afterTasks }) => {
          // A turn is its own task: it never lands inside the task that started the run.
          for (let index = 0; index <= afterTasks; index += 1) await macrotask();
          const threadId = `t${thread % plans.length}`;
          if (shouldHold(threadId) && !held.has(threadId)) violations.push(`turn admitted on summarized ${threadId}`);
        });
        const cancel = (async () => {
          if (cancelAfterTasks === undefined) return;
          for (let index = 0; index < cancelAfterTasks; index += 1) await macrotask();
          cancelled = true;
          service.cancel(evacuationId);
        })();
        await Promise.all([...turnAttempts, cancel]);
        for (let index = 0; index < 200 && service.snapshot()?.phase === "running"; index += 1) await macrotask();
        expect(violations).toEqual([]);
        expect(service.snapshot()?.phase).not.toBe("running");
        expect([...held]).toEqual([]);
      },
    ), { numRuns: 60 });
  });

  it("refreshes the summary and re-acquires the hold on retryFailed after a failed transfer", async () => {
    const held = new Set<string>();
    let summaryVersion = 0;
    let attempt = 0;
    const sentSummaries: string[] = [];
    const heldAtSummarize: boolean[] = [];
    const heldAtSend: boolean[] = [];
    const service = new ThreadEvacuationService({
      newId: (() => {
        let n = 0;
        return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
      })(),
      now: () => 1,
      onUpdate: () => {},
      hold: ({ threadId }) => {
        held.add(threadId);
        return () => {
          held.delete(threadId);
        };
      },
      summarize: async ({ threadId }) => {
        heldAtSummarize.push(held.has(threadId));
        summaryVersion += 1;
        return { summary: `summary-v${summaryVersion}`, source: "agent", warnings: [] };
      },
      send: async (request, options) => {
        attempt += 1;
        heldAtSend.push(held.has(request.sourceThreadId));
        sentSummaries.push(options.summary!.summary);
        if (attempt === 1) throw new Error("network blip");
        return {
          handoffId: request.handoffId!, sourceThreadId: request.sourceThreadId, instanceId: "pwr_studio",
          backend: "codex", threadId: "moved-t0", directoryPath: "/w",
          sourceArchived: false, sourceLocked: true, warnings: [],
        };
      },
    });
    const { evacuationId } = service.start({
      targetInstanceId: "pwr_studio", targetLabel: "Studio", quitWhenDone: false,
      defaults: { summaryMode: "agent" },
      threads: [{ backend: "codex", threadId: "t0" }],
    });
    for (let index = 0; index < 30 && service.snapshot()?.phase === "running"; index += 1) await Promise.resolve();
    expect(service.snapshot()?.phase).toBe("partial");
    expect([...held]).toEqual([]);

    service.retryFailed(evacuationId);
    for (let index = 0; index < 30 && service.snapshot()?.phase === "running"; index += 1) await Promise.resolve();
    expect(service.snapshot()?.phase).toBe("done");
    expect([...held]).toEqual([]);
    expect(heldAtSummarize).toEqual([false, false]);
    expect(heldAtSend).toEqual([true, true]);
    expect(sentSummaries).toEqual(["summary-v1", "summary-v2"]);
  });

  it("coalesces in-run thread transitions so snapshot clones stay O(N) per throttle window", async () => {
    // Scaling regression: immediate publish() on every phase/settlement cloned all N rows
    // ~6*N times (240,200 cloned rows at N=200), even when progressThrottleMs was set.
    const measure = async (n: number) => {
      let updates = 0;
      let clonedRows = 0;
      let id = 0;
      const service = new ThreadEvacuationService({
        newId: () => `00000000-0000-4000-8000-${String(++id).padStart(12, "0")}`,
        now: () => 1,
        progressThrottleMs: 250,
        onUpdate: (snapshot) => {
          updates += 1;
          clonedRows += snapshot.threads.length;
        },
        summarize: async ({ threadId, onState }) => {
          onState("wrap_up");
          onState("agent");
          return { summary: `s ${threadId}`, source: "agent", warnings: [] };
        },
        send: async (request, options) => {
          options.onProgress?.({
            handoffId: request.handoffId!, sourceThreadId: request.sourceThreadId,
            phase: "send", bytesCommitted: 1024, bytesSent: 1024, bytesTotal: 2048,
            link: "connected", cancelable: true, transport: "resumable",
          });
          options.onProgress?.({
            handoffId: request.handoffId!, sourceThreadId: request.sourceThreadId,
            phase: "import", link: "connected", cancelable: false, transport: "resumable",
          });
          return {
            handoffId: request.handoffId!, sourceThreadId: request.sourceThreadId, instanceId: "pwr_studio",
            backend: "codex", threadId: `moved-${request.sourceThreadId}`, directoryPath: "/w",
            sourceArchived: false, sourceLocked: true, warnings: [],
          };
        },
      });
      service.start({
        targetInstanceId: "pwr_studio", quitWhenDone: false, defaults: { summaryMode: "agent" },
        threads: Array.from({ length: n }, (_, index) => ({ backend: "codex" as const, threadId: `t${index}` })),
      });
      for (let index = 0; index < 1_000 && service.isRunning(); index += 1) await Promise.resolve();
      service.dispose();
      return { updates, clonedRows };
    };
    const large = await measure(100);
    expect(large.updates).toBeLessThanOrEqual(4);
    expect(large.clonedRows).toBeLessThanOrEqual(400);
  });

  it("aborts active work and releases move holds on dispose()", async () => {
    const held = new Set<string>();
    let capturedSignal: AbortSignal | undefined;
    const service = new ThreadEvacuationService({
      newId: (() => {
        let n = 0;
        return () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
      })(),
      onUpdate: () => {},
      hold: ({ threadId }) => {
        held.add(threadId);
        return () => {
          held.delete(threadId);
        };
      },
      summarize: async () => ({ summary: "brief", source: "agent", warnings: [] }),
      send: async (_request, options) => {
        capturedSignal = options.signal;
        return await new Promise(() => undefined);
      },
    });
    service.start({
      targetInstanceId: "pwr_studio", targetLabel: "Studio", quitWhenDone: false,
      defaults: { summaryMode: "agent" },
      threads: [{ backend: "codex", threadId: "t0" }],
    });
    await ticks(5);
    expect([...held]).toEqual(["t0"]);
    expect(capturedSignal?.aborted).toBe(false);
    service.dispose();
    expect(capturedSignal?.aborted).toBe(true);
    expect([...held]).toEqual([]);
  });
});
