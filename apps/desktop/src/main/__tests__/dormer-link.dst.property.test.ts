import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopFederationVpnPreference } from "@pwragent/shared/contracts/settings";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

type FakeStat = { ino: number; size: number; mtimeMs: number; isFile: () => boolean };

const mocks = vi.hoisted(() => ({
  stat: vi.fn<(file: string) => Promise<FakeStat>>(),
  readFederationConfig: vi.fn<() => {
    quicLinkPath?: string;
    directConnections?: boolean;
    vpnPreference?: DesktopFederationVpnPreference;
  }>(() => ({ directConnections: true })),
}));

vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  stat: (file: string) => mocks.stat(file),
}));
vi.mock("../log", () => ({
  getMainLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock("../settings/desktop-settings-singleton", () => ({
  getDesktopSettingsService: () => ({ readFederationConfig: mocks.readFederationConfig }),
}));

import { DormerLinkFinder, type LinkGreeting } from "../federation/dormer-link";
import { DesktopFederationRuntime } from "../federation/federation-runtime";

afterEach(() => {
  vi.clearAllMocks();
});

type DiskEntry =
  | { kind: "missing" }
  | { kind: "present"; versionId: number; greeting: LinkGreeting | undefined };

function makeStat(versionId: number): FakeStat {
  return { ino: 100 + versionId, size: 1000 + versionId * 17, mtimeMs: 1_700_000_000_000 + versionId * 1000, isFile: () => true };
}

function expectedFromDisk(paths: readonly string[], disk: ReadonlyMap<string, DiskEntry>) {
  let outdated: { state: "outdated"; path: string } | undefined;
  for (const file of paths) {
    const entry = disk.get(file);
    if (!entry || entry.kind === "missing") continue;
    if (entry.greeting) {
      return {
        state: "ready" as const,
        command: [file, "pwr-link"] as [string, string],
        version: entry.greeting.version,
        vpnPreference: entry.greeting.vpnPreference,
      };
    }
    outdated ??= { state: "outdated", path: file };
  }
  return outdated;
}

type FinderOp =
  | { kind: "find"; again: boolean }
  | { kind: "setDisk"; pathIndex: 0 | 1; state: "missing" | "outdated" | "ready-old" | "ready-new" };

const finderOpArb: fc.Arbitrary<FinderOp> = fc.oneof(
  { weight: 4, arbitrary: fc.boolean().map(again => ({ kind: "find" as const, again })) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("setDisk" as const),
      pathIndex: fc.constantFrom<0 | 1>(0, 1),
      state: fc.constantFrom<"missing" | "outdated" | "ready-old" | "ready-new">("missing", "outdated", "ready-old", "ready-new"),
    }),
  },
);

const PATHS = ["/Applications/Dormer.app/Contents/MacOS/dormer", "/Users/dev/Applications/Dormer.app/Contents/MacOS/dormer"] as const;

async function runFinderScenario(ops: readonly FinderOp[], scheduler: fc.Scheduler) {
  const disk = new Map<string, DiskEntry>(PATHS.map(p => [p, { kind: "missing" }]));
  let versionSeq = 0;
  let probeCount = 0;
  // Tracks which current disk versionId each path has already been stat'd and
  // probed at. Because `versionSeq` is strictly monotonic across every
  // non-missing `setDisk`, an entry present here after all concurrent
  // operations settle must still be cached in `DormerLinkFinder` (not
  // clobbered or deleted by a stale `stat`).
  const observedStatVersion = new Map<string, number>();
  const probedVersion = new Map<string, number>();

  const scheduledStat = scheduler.scheduleFunction(async (file: string): Promise<FakeStat | undefined> => {
    const entry = disk.get(file);
    if (!entry || entry.kind === "missing") return undefined;
    observedStatVersion.set(file, Math.max(observedStatVersion.get(file) ?? 0, entry.versionId));
    return makeStat(entry.versionId);
  });
  mocks.stat.mockImplementation(async (file: string): Promise<FakeStat> => {
    const result = await scheduledStat(file);
    if (!result) {
      const error = new Error("ENOENT") as NodeJS.ErrnoException;
      error.code = "ENOENT";
      throw error;
    }
    return result;
  });

  const scheduledProbe = scheduler.scheduleFunction(async (file: string): Promise<LinkGreeting | undefined> => {
    probeCount += 1;
    const entry = disk.get(file);
    if (entry?.kind === "present") {
      if (observedStatVersion.get(file) === entry.versionId) {
        probedVersion.set(file, entry.versionId);
      }
      return entry.greeting;
    }
    return undefined;
  });

  const finder = new DormerLinkFinder([...PATHS], scheduledProbe);
  const inflight: Promise<unknown>[] = [];

  for (const op of ops) {
    if (op.kind === "setDisk") {
      const file = PATHS[op.pathIndex];
      probedVersion.delete(file);
      if (op.state === "missing") {
        disk.set(file, { kind: "missing" });
      } else {
        versionSeq += 1;
        const greeting: LinkGreeting | undefined =
          op.state === "outdated" ? undefined
            : op.state === "ready-old" ? { version: "0.2.0", vpnPreference: false }
              : { version: "0.3.0", vpnPreference: true };
        disk.set(file, { kind: "present", versionId: versionSeq, greeting });
      }
    } else {
      inflight.push(finder.find(op.again));
    }
    if (scheduler.count() > 0) {
      await scheduler.waitOne();
    }
  }

  let settled = false;
  const allDone = Promise.all(inflight).then(() => { settled = true; });
  await drainSchedulerUntil(scheduler, () => settled);
  await allDone;

  // Determine whether every path inspected by a trailing `find(false)` was
  // already probed at its final on-disk versionId after its last `setDisk`.
  let allFinalPathsAlreadyProbed = true;
  for (const file of PATHS) {
    const entry = disk.get(file);
    if (!entry || entry.kind === "missing") continue;
    if (probedVersion.get(file) !== entry.versionId) {
      allFinalPathsAlreadyProbed = false;
      break;
    }
    if (entry.greeting) break;
  }

  // After all concurrent operations settle, a fresh find() must match the
  // current on-disk state and hit the cache (zero new probes) whenever the
  // settled version was already probed (falsifies stale-stat cache clobbers).
  const probesBeforeFinal = probeCount;
  let finalResult: unknown;
  let finalDone = false;
  const finalPromise = finder.find(false).then(result => {
    finalResult = result;
    finalDone = true;
  });
  await drainSchedulerUntil(scheduler, () => finalDone);
  await finalPromise;

  expect(finalResult).toEqual(expectedFromDisk(PATHS, disk));
  if (allFinalPathsAlreadyProbed) {
    expect(probeCount).toBe(probesBeforeFinal);
  }
}

describe("DormerLinkFinder & recheckDormer DST/MBT audit", () => {
  it("does not clobber a newer cached ready Dormer when an older stat resolves late (counterexample)", async () => {
    const file = PATHS[0];
    const stat1 = Promise.withResolvers<FakeStat>();
    const stat2 = Promise.withResolvers<FakeStat>();
    let statCalls = 0;
    mocks.stat.mockImplementation(() => {
      statCalls += 1;
      if (statCalls === 1) return stat1.promise;
      if (statCalls === 2) return stat2.promise;
      return Promise.resolve(makeStat(2));
    });
    const probe = vi.fn<(_file: string) => Promise<LinkGreeting | undefined>>()
      .mockResolvedValueOnce({ version: "0.3.0", vpnPreference: true })
      .mockResolvedValueOnce({ version: "0.2.0", vpnPreference: false });

    const finder = new DormerLinkFinder([file], probe);
    const first = finder.find(false);
    const second = finder.find(false);

    // Call 2 sees the newly upgraded binary (version 2) first and caches it.
    stat2.resolve(makeStat(2));
    await expect(second).resolves.toEqual({
      state: "ready",
      command: [file, "pwr-link"],
      version: "0.3.0",
      vpnPreference: true,
    });

    // Call 1's older stat (version 1) resolves afterwards; it must NOT overwrite
    // the cache with a probe for version 1 or spawn a redundant probe.
    stat1.resolve(makeStat(1));
    await first;

    expect(probe).toHaveBeenCalledTimes(1);
    await expect(finder.find(false)).resolves.toEqual({
      state: "ready",
      command: [file, "pwr-link"],
      version: "0.3.0",
      vpnPreference: true,
    });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("still re-probes a cached outdated binary on find(true) when a concurrent find(false) finishes stat first (counterexample)", async () => {
    const file = PATHS[0];
    const retryStat = Promise.withResolvers<FakeStat>();
    const pollStat = Promise.withResolvers<FakeStat>();
    let statCalls = 0;
    mocks.stat.mockImplementation(() => {
      statCalls += 1;
      if (statCalls === 1) return Promise.resolve(makeStat(1));
      if (statCalls === 2) return retryStat.promise;
      if (statCalls === 3) return pollStat.promise;
      return Promise.resolve(makeStat(1));
    });
    const probe = vi.fn<(_file: string) => Promise<LinkGreeting | undefined>>()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ version: "0.3.0", vpnPreference: true });

    const finder = new DormerLinkFinder([file], probe);
    // Prime the cache with an outdated probe result on version 1.
    await expect(finder.find(false)).resolves.toEqual({ state: "outdated", path: file });
    expect(probe).toHaveBeenCalledTimes(1);

    // Operator clicks "Check again" (find(true), token 2) while a background status
    // poll (find(false), token 3) completes stat(file) first on the unchanged file.
    const retry = finder.find(true);
    const poll = finder.find(false);
    pollStat.resolve(makeStat(1));
    await expect(poll).resolves.toEqual({ state: "outdated", path: file });
    expect(probe).toHaveBeenCalledTimes(1);

    // When find(true) resumes, it must still re-probe the cached outdated entry.
    retryStat.resolve(makeStat(1));
    await expect(retry).resolves.toEqual({
      state: "ready",
      command: [file, "pwr-link"],
      version: "0.3.0",
      vpnPreference: true,
    });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  it("scales O(1) in probes across N status polls on an unchanged Dormer install", async () => {
    const file = PATHS[0];
    mocks.stat.mockResolvedValue(makeStat(1));
    for (const polls of [10, 20, 40]) {
      const probe = vi.fn(async (): Promise<LinkGreeting> => ({ version: "0.3.0", vpnPreference: true }));
      const finder = new DormerLinkFinder([file], probe);
      const results = await Promise.all(Array.from({ length: polls }, () => finder.find(false)));
      expect(results.every(r => r?.state === "ready" && r.vpnPreference)).toBe(true);
      expect(probe).toHaveBeenCalledTimes(1);
    }
  });

  it("converges to the true on-disk Dormer under arbitrary stat/probe interleavings", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(finderOpArb, { minLength: 1, maxLength: 14, size: "max" }),
        fc.scheduler(),
        async (ops, scheduler) => {
          await runFinderScenario(ops, scheduler);
        },
      ),
      { numRuns: dstRunCount(25) },
    );
  });

  it("restarts Federation once when Dormer gains vpn-preference and Prefer VPN was waiting for it (counterexample)", async () => {
    mocks.readFederationConfig.mockReturnValue({ directConnections: true, vpnPreference: "prefer" });
    let dormer: unknown = { state: "ready", command: [PATHS[0], "pwr-link"], version: "0.2.0", vpnPreference: false };
    const restart = vi.fn(async () => {});
    const runtime = Object.assign(new DesktopFederationRuntime(), {
      dormerLinks: { find: async () => dormer },
      restart,
    });
    const quicCommand = () => (runtime as unknown as { quicCommand(): Promise<string[] | undefined> }).quicCommand();

    // Started with Dormer 0.2.0 (lacks vpn-preference) while operator wants Prefer VPN.
    await expect(quicCommand()).resolves.toEqual([PATHS[0], "pwr-link"]);
    await runtime.recheckDormer();
    expect(restart).not.toHaveBeenCalled();

    // Operator updates Dormer to 0.3.0 (supports vpn-preference) and clicks Check again.
    dormer = { state: "ready", command: [PATHS[0], "pwr-link"], version: "0.3.0", vpnPreference: true };
    await runtime.recheckDormer();
    expect(restart).toHaveBeenCalledTimes(1);

    // Clicking Check again a second time does not restart again.
    await runtime.recheckDormer();
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("does not restart on a same-path Dormer upgrade when vpnPreference is avoid", async () => {
    mocks.readFederationConfig.mockReturnValue({ directConnections: true, vpnPreference: "avoid" });
    let dormer: unknown = { state: "ready", command: [PATHS[0], "pwr-link"], version: "0.2.0", vpnPreference: false };
    const restart = vi.fn(async () => {});
    const runtime = Object.assign(new DesktopFederationRuntime(), {
      dormerLinks: { find: async () => dormer },
      restart,
    });
    const quicCommand = () => (runtime as unknown as { quicCommand(): Promise<string[] | undefined> }).quicCommand();

    await expect(quicCommand()).resolves.toEqual([PATHS[0], "pwr-link"]);
    dormer = { state: "ready", command: [PATHS[0], "pwr-link"], version: "0.3.0", vpnPreference: true };
    await runtime.recheckDormer();
    expect(restart).not.toHaveBeenCalled();
  });

  it("restarts once when recheckDormer switches to a higher-priority Dormer binary path", async () => {
    mocks.readFederationConfig.mockReturnValue({ directConnections: true, vpnPreference: "avoid" });
    let dormer: unknown = { state: "ready", command: [PATHS[1], "pwr-link"], version: "0.2.0", vpnPreference: false };
    const restart = vi.fn(async () => {});
    const runtime = Object.assign(new DesktopFederationRuntime(), {
      dormerLinks: { find: async () => dormer },
      restart,
    });
    const quicCommand = () => (runtime as unknown as { quicCommand(): Promise<string[] | undefined> }).quicCommand();

    await expect(quicCommand()).resolves.toEqual([PATHS[1], "pwr-link"]);
    dormer = { state: "ready", command: [PATHS[0], "pwr-link"], version: "0.3.0", vpnPreference: true };
    await runtime.recheckDormer();
    expect(restart).toHaveBeenCalledTimes(1);
    await runtime.recheckDormer();
    expect(restart).toHaveBeenCalledTimes(1);
  });
});
