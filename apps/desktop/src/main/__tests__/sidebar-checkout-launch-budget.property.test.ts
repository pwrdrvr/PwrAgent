import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { runGitCommand } from "../app-server/git-executable";
import { gitSubprocessDiagnostics } from "../diagnostics/git-subprocess-diagnostics";
import { SidebarCheckoutLaunchBudget, sidebarCheckoutLaunchBudget } from "../git-info/sidebar-checkout-launch-budget";
import * as metadata from "../pr-status/pr-metadata-process";
import { StackReadObservation } from "../stacks/stack-reader";
import { STACK_CHECKOUT_SCAN_LIMITS } from "../git-info/stack-checkout-store";
import { runPrMetadataGit, runPrMetadataProcess, SharedPrMetadataRead } from "../pr-status/pr-metadata-process";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("protects the actual launch boundary across callers and leaves process slots available", async () => {
  const warn = vi.fn();
  let now = 0;
  const budget = new SidebarCheckoutLaunchBudget(2, 60_000, () => now, warn);
  vi.spyOn(sidebarCheckoutLaunchBudget, "run").mockImplementation(budget.run.bind(budget));
  const startGit = gitSubprocessDiagnostics.startGit.bind(gitSubprocessDiagnostics);
  const start = vi.spyOn(gitSubprocessDiagnostics, "startGit").mockImplementationOnce((...args) => {
    // A pause in diagnostics can age out an early debit before the child launches.
    now += 60_001;
    return startGit(...args);
  });
  const controller = new AbortController();
  const options = {
    purpose: "stack-checkout", stackCheckoutSource: "sidebar", sidebarObservation: { id: 1, backend: "all" }, signal: controller.signal,
  } as const;
  const run = () => runPrMetadataGit(process.cwd(), ["--version"], options, { signal: controller.signal });
  await run();
  await runGitCommand(process.cwd(), ["--version"], {
    ...options, sidebarObservation: { id: 2, backend: "codex" }, stackCheckoutOperation: "verification",
  });

  const blocked = Promise.allSettled(Array.from({ length: 10 }, run));
  try {
    await runPrMetadataProcess(async () => {});
    await runPrMetadataGit(process.cwd(), ["--version"], { ...options, stackCheckoutSource: "selected-detail" });
    expect.soft(start.mock.calls.map(([, , , source]) => source)).toEqual(["sidebar", "sidebar", "selected-detail"]);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      source: "sidebar", startedByOperation: { discovery: 1, verification: 1 }, waitingFor: "discovery",
      startedObservations: 2, waitingObservation: 1, waitingBackend: "all",
    }));
  } finally {
    controller.abort();
    const outcomes = await blocked;
    expect(outcomes.every(result => result.status === "rejected" && result.reason === controller.signal.reason)).toBe(true);
  }
});

it.each(["stack-checkout", "stack-status"] as const)("keeps shared %s Git alive for its remaining current owner", async purpose => {
  const stale = new AbortController();
  const resolving = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const starts = vi.spyOn(gitSubprocessDiagnostics, "startGit");
  const read = new SharedPrMetadataRead(demand => runPrMetadataGit(process.cwd(), ["--version"], {
    purpose, stackCheckoutSource: purpose === "stack-checkout" ? "sidebar" : undefined, signal: demand.signal,
    beforeSpawn: () => { resolving.resolve(); return release.promise; },
  }, demand));
  const readers = Promise.allSettled([
    read.read({ signal: stale.signal, checkGitDemand: () => stale.abort() }),
    read.read({}),
  ]);
  await resolving.promise;
  release.resolve();
  const [old, current] = await readers;
  expect(old).toEqual({ status: "rejected", reason: stale.signal.reason });
  expect(current).toMatchObject({ status: "fulfilled", value: { stdout: expect.stringContaining("git version") } });
  expect(starts).toHaveBeenCalledTimes(1);
});

it("checks the current owner after async resolution for status Git without charging checkout capacity", async () => {
  const budget = vi.spyOn(sidebarCheckoutLaunchBudget, "run");
  const starts = vi.spyOn(gitSubprocessDiagnostics, "startGit");
  const owner = new AbortController();
  const checkGitDemand = vi.fn(() => owner.abort());
  const command = runPrMetadataGit(process.cwd(), ["--version"], {
    purpose: "stack-status", beforeSpawn: async () => { await Promise.resolve(); },
  }, { signal: owner.signal, checkGitDemand });
  expect((await Promise.allSettled([command]))[0]).toEqual({ status: "rejected", reason: owner.signal.reason });
  expect(checkGitDemand).toHaveBeenCalledOnce();
  expect(starts).not.toHaveBeenCalled();
  expect(budget).not.toHaveBeenCalled();
});

it("identifies the reservation holder when a different observation waits before any target starts", async () => {
  const warn = vi.fn();
  const budget = new SidebarCheckoutLaunchBudget(2, 2_000, () => 0, warn);
  const release = Promise.withResolvers<void>();
  const controller = new AbortController();
  const holder = { id: 7, backend: "codex" } as const;
  const reserved = [1, 2].map(() => budget.run("roster-recheck", undefined, () => release.promise, holder,
    undefined, { cwd: "/private/checkout", pathClass: "root" }));
  const blocked = budget.run("verification", controller.signal, async () => {}, { id: 8, backend: "all" });
  try {
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      waitingObservation: 8, waitingBackend: "all", waiting: 1, reserved: 2, windowStarts: 0,
      busiest: { observation: 7, backend: "codex", operation: "roster-recheck", pathClass: "root", starts: 0, reserved: 2, distinctCwds: 1 },
    }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("/private/checkout");
  } finally {
    controller.abort();
    release.resolve();
    await Promise.allSettled([...reserved, blocked]);
  }
});

it("reports sustained launches from one observation even when Git is slower than the circuit window", async () => {
  let now = 0;
  const warn = vi.fn();
  const budget = new SidebarCheckoutLaunchBudget(2, 2_000, () => now, warn);
  const owner = { id: 9, backend: "all" } as const;
  for (let i = 0; i < 6; i++) {
    await budget.run(i % 2 ? "verification" : "discovery", undefined, async started => started(), owner,
      undefined, { cwd: "/private/checkout", pathClass: "subdirectory" });
    now += 2_001;
  }
  expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    reason: "observation-volume", observation: 9, backend: "all", observationStarts: 3, sinceFirstStartMs: 4_002, distinctCwdsAtLeast: 1,
    byOperation: { discovery: 2, verification: 1 }, byPathClass: { subdirectory: 3 },
  }));
  expect(JSON.stringify(warn.mock.calls)).not.toContain("/private/checkout");
});

it.each(["roster config", "checkout relationship"] as const)("bounds %s rechecks once the projection must retry", async kind => {
  const observation = new StackReadObservation({}, { source: "sidebar" });
  const size = 4 * STACK_CHECKOUT_SCAN_LIMITS.concurrency;
  const checkouts = Array.from({ length: size }, (_, i) => ({ cwd: String(i), root: String(i), commonDir: String(i) }));
  const members = new Map(checkouts.map(seed => [seed, {
    gitDir: seed.commonDir,
    roster: { seed, configVersion: "obsolete", roots: new Set([seed.root]), remoteCandidates: [] },
  }]));
  if (kind === "roster config") vi.spyOn(observation, "rosterMember").mockImplementation(checkout => members.get(checkout));
  const hold = Promise.withResolvers<void>();
  const config = vi.spyOn(metadata, "runPrMetadataGit").mockImplementation(async () => {
    await hold.promise;
    return { stdout: "changed", stderr: "" };
  });
  const result = kind === "roster config" ? observation.rostersStillMatch([...checkouts, ...checkouts])
    : observation.checkoutsStillMatch(checkouts);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect.soft(config.mock.calls.length).toBeLessThanOrEqual(STACK_CHECKOUT_SCAN_LIMITS.concurrency);
  } finally {
    hold.resolve();
  }
  expect(await result).toBe(false);
  expect(config.mock.calls.length).toBeLessThanOrEqual(STACK_CHECKOUT_SCAN_LIMITS.concurrency);
  expect(config).toHaveBeenCalled();
});

it("charges delayed spawns at launch and returns an unused reservation on failure", async () => {
  vi.useFakeTimers();
  const budget = new SidebarCheckoutLaunchBudget(2, 20, Date.now, vi.fn());
  const resolveGit = Promise.withResolvers<void>();
  const starts: number[] = [];
  const request = (before?: Promise<void>) => budget.run("verification", undefined, async started => {
    await before;
    started();
    starts.push(Date.now());
  });
  const first = request(resolveGit.promise);
  await expect(budget.run("discovery", undefined, async () => { throw new Error("resolver failed"); })).rejects.toThrow("resolver failed");
  await vi.advanceTimersByTimeAsync(50);
  resolveGit.resolve();
  await first;
  await request();
  const third = request();
  await vi.advanceTimersByTimeAsync(19);
  expect(starts).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  await third;
  expect(starts[2]! - starts[0]!).toBe(20);
});

it("rate-limits warnings across recovery and renewed pressure", async () => {
  vi.useFakeTimers();
  const warn = vi.fn();
  const budget = new SidebarCheckoutLaunchBudget(1, 10, Date.now, warn);
  const wave = async () => {
    const starts = [1, 2, 3].map(() => budget.run("discovery", undefined, async started => started()));
    await vi.advanceTimersByTimeAsync(30);
    await Promise.all(starts);
  };
  await wave();
  await wave();
  expect(warn).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(30_000);
  await wave();
  expect(warn).toHaveBeenCalledTimes(2);
});

it("agrees with a FIFO model of rolling starts, aborts, and recovery", async () => {
  vi.useFakeTimers();
  const operations = fc.array(fc.record({
    requests: fc.integer({ min: 0, max: 5 }),
    cancel: fc.nat(100),
    advance: fc.constantFrom(0, 1, 9, 10, 11),
  }), { minLength: 5, maxLength: 20 });
  await fc.assert(fc.asyncProperty(operations, async (steps) => {
    const budget = new SidebarCheckoutLaunchBudget(3, 10, Date.now, vi.fn());
    const controllers: AbortController[] = [];
    const work: Promise<unknown>[] = [];
    const actual: number[] = [];
    const expected: number[] = [];
    const queued: number[] = [];
    const history: number[] = [];
    let time = 0;
    const admit = () => {
      while (history.length && history[0]! <= time - 10) history.shift();
      while (queued.length && history.length < 3) {
        expected.push(queued.shift()!);
        history.push(time);
      }
    };
    const advance = async (ms: number) => {
      for (let elapsed = 0; elapsed < ms; elapsed++) {
        time++;
        admit();
      }
      await vi.advanceTimersByTimeAsync(ms);
      expect(actual).toEqual(expected);
    };
    try {
      for (const step of steps) {
        for (let i = 0; i < step.requests; i++) {
          const id = controllers.length;
          const controller = new AbortController();
          controllers.push(controller);
          queued.push(id);
          admit();
          work.push(budget.run("discovery", controller.signal, async started => {
            started();
            actual.push(id);
          }).catch(error => { if (error !== controller.signal.reason) throw error; }));
        }
        await advance(0);
        if (controllers.length) {
          const id = step.cancel % controllers.length;
          controllers[id]!.abort();
          const index = queued.indexOf(id);
          if (index >= 0) queued.splice(index, 1);
        }
        await advance(step.advance);
      }
      await advance(10 * controllers.length);
    } finally {
      for (const controller of controllers) controller.abort();
      await Promise.all(work);
    }
  }), { numRuns: 5, seed: 49024913 });
});
