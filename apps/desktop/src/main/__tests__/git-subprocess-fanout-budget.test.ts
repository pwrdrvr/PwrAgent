import { describe, expect, it, vi } from "vitest";
import type { PrSummary } from "@pwragent/shared/contracts/navigation";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import {
  GitWorkingStateService,
  probeWorktreeWorkingState,
} from "../app-server/git-working-state-service";
import { BACKGROUND_WORKTREE_WORKING_STATE_BATCH_SIZE } from "../app-server/thread-working-state-refresh-policy";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import {
  expectProcessFanoutBudget,
  expectSubquadraticScaling,
  readProcessFanoutBudget,
} from "./fixtures/process-fanout-budget";
import {
  activeWorkingStateThread,
  createOverlayStoreMock,
  createTestDesktopBackendRegistry,
  expectEventually,
  MockBackendClient,
  sampleGitWorkingState,
} from "./helpers/backend-registry-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";

describe("migrated Git subprocess fanout budgets (10x / 100x topologies)", () => {
  it("keeps working-state cold probe and warm repeat reads O(1) across 10 and 100 candidate base branches", async () => {
    const headCommit = "a".repeat(40);
    const baseCommit = "b".repeat(40);

    const runTopology = async (candidateCount: number) => {
      const candidateNames = [
        "main",
        "master",
        "develop",
        "development",
        "trunk",
        ...Array.from(
          { length: candidateCount - 5 },
          (_unused, index) => `release/${index}`,
        ),
      ];
      let gitSpawns = 0;
      const runGit = async (_cwd: string, args: string[]): Promise<string> => {
        gitSpawns += 1;
        if (args.includes("--numstat")) return "";
        if (args.includes("status")) return "";
        if (args[args.length - 1] === "--verbose") return "origin\n";
        if (args.includes("rev-parse") && args.includes("--verify")) {
          return `${headCommit}\n`;
        }
        if (args.includes("rev-parse") && args.includes("--abbrev-ref")) {
          return "feature/fixed-budget\n";
        }
        if (args.includes("config")) return "";
        if (args.includes("symbolic-ref")) return "refs/remotes/origin/main\n";
        if (args.includes("for-each-ref")) {
          return candidateNames
            .map((name, index) => {
              const ahead = name === "release/0" ? 1 : index + 10;
              const behind = name === "release/0" ? 2 : index + 20;
              return `refs/remotes/origin/${name}\0${String(index + 1).padStart(40, "0")}\0${ahead} ${behind}`;
            })
            .join("\n");
        }
        if (args.includes("merge-base")) return `${baseCommit}\n`;
        if (args.includes("rev-list") && args.includes("--count")) return "0\n";
        throw new Error(`unexpected git invocation: ${args.join(" ")}`);
      };

      // 1. Direct cold probe over N candidate branches.
      const probed = await probeWorktreeWorkingState("/repo/wt", { runGit });
      expect(probed).toMatchObject({
        baseBranch: "release/0",
        baseCommit,
        baseBehindCommitCount: 1,
        baseAheadCommitCount: 2,
      });
      const coldGitSpawns = gitSpawns;

      // 2. Service cold read followed by N warm repeat reads.
      const service = new GitWorkingStateService({ runGit });
      await service.readWorkingState("/repo/wt");
      gitSpawns = 0;
      for (let repeat = 0; repeat < candidateCount; repeat += 1) {
        const cached = await service.readWorkingState("/repo/wt");
        expect(cached?.baseBranch).toBe("release/0");
      }
      const warmRepeatGitSpawns = gitSpawns;

      return {
        coldGitSpawns,
        warmRepeatGitSpawns,
      };
    };

    const small = await runTopology(10);
    const large = await runTopology(100);

    expectProcessFanoutBudget({
      scenario: "working-state-probe-10x",
      note: "10 candidate base branches: cold probeWorktreeWorkingState + 10 warm GitWorkingStateService repeat reads",
      counts: small,
    });
    expectProcessFanoutBudget({
      scenario: "working-state-probe-100x",
      note: "100 candidate base branches: cold probeWorktreeWorkingState + 100 warm GitWorkingStateService repeat reads",
      counts: large,
    });

    expectSubquadraticScaling({
      name: "working-state cold Git spawns",
      smallN: 10,
      largeN: 100,
      smallCount: small.coldGitSpawns,
      largeCount: large.coldGitSpawns,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "working-state warm repeat Git spawns",
      smallN: 10,
      largeN: 100,
      smallCount: small.warmRepeatGitSpawns,
      largeCount: large.warmRepeatGitSpawns,
      maxRatio: 1,
    });
  });

  it("fails fast when reading an unknown counter key from readProcessFanoutBudget", () => {
    const budget = readProcessFanoutBudget("working-state-probe-100x") as Record<string, number>;
    expect(budget.coldGitSpawns).toBe(11);
    expect(() => budget.renamedOrMissingCounter).toThrow(
      /Unknown process\/fanout budget counter "renamedOrMissingCounter" in scenario "working-state-probe-100x"/,
    );
  });

  it("caps automatic fleet working-state refresh to 1 in-flight batch across 10 and 100 worktrees", async () => {
    const runTopology = async (size: number) => {
      let releaseProbe: (() => void) | undefined;
      const probeReleased = new Promise<void>((resolve) => {
        releaseProbe = resolve;
      });
      const readWorkingStateEntries = vi.fn((paths: string[]) =>
        (async function* () {
          await probeReleased;
          for (const entryPath of paths) {
            yield { worktreePath: entryPath, gitWorkingState: sampleGitWorkingState };
          }
        })(),
      );
      const overlayStore = {
        ...createOverlayStoreMock(),
        readThreadGitWorkingStateCache: vi.fn(async () => ({})),
        writeThreadGitWorkingStateCacheEntry: vi.fn(async () => undefined),
      };
      const registry = createTestDesktopBackendRegistry({
        codexClient: new MockBackendClient({ threads: [] }),
        gitWorkingStateService: {
          readWorkingStateEntries,
        } as unknown as GitWorkingStateService,
        overlayStore,
      });
      const worktreePaths = Array.from(
        { length: size },
        (_unused, index) => `/worktrees/fleet-${index}`,
      );
      const threads = worktreePaths.map((worktreePath) =>
        activeWorkingStateThread({ worktreePath }),
      );

      try {
        const first = await registry.refreshThreadGitWorkingStates(threads);
        expect(first.scheduledCount).toBe(
          Math.min(size, BACKGROUND_WORKTREE_WORKING_STATE_BATCH_SIZE),
        );
        let inFlightRescheduledCount = 0;
        for (let request = 1; request < size; request += 1) {
          const next = await registry.refreshThreadGitWorkingStates(threads);
          inFlightRescheduledCount += next.scheduledCount;
        }
        await expectEventually(async () => readWorkingStateEntries.mock.calls.length, 1);
        expect(readWorkingStateEntries.mock.calls.map(([paths]) => paths)).toEqual([
          worktreePaths.slice(0, Math.min(size, BACKGROUND_WORKTREE_WORKING_STATE_BATCH_SIZE)),
        ]);

        return {
          inFlightRescheduledCount,
          initialScheduledCount: first.scheduledCount,
          roundsStarted: readWorkingStateEntries.mock.calls.length,
        };
      } finally {
        releaseProbe?.();
        await registry.close();
      }
    };

    const small = await runTopology(10);
    const large = await runTopology(100);

    expectProcessFanoutBudget({
      scenario: "automatic-fleet-working-state-10x",
      note: "10 worktrees + 10 navigation refreshes while in-flight: 1 bounded batch round (8) and 0 overlapping reschedules",
      counts: small,
    });
    expectProcessFanoutBudget({
      scenario: "automatic-fleet-working-state-100x",
      note: "100 worktrees + 100 navigation refreshes while in-flight: 1 bounded batch round (8) and 0 overlapping reschedules",
      counts: large,
    });

    expectSubquadraticScaling({
      name: "automatic fleet rounds started",
      smallN: 10,
      largeN: 100,
      smallCount: small.roundsStarted,
      largeCount: large.roundsStarted,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "automatic fleet initial scheduled worktrees",
      smallN: 10,
      largeN: 100,
      smallCount: small.initialScheduledCount,
      largeCount: large.initialScheduledCount,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "automatic fleet in-flight rescheduled count",
      smallN: 10,
      largeN: 100,
      smallCount: small.inFlightRescheduledCount,
      largeCount: large.inFlightRescheduledCount,
      maxRatio: 1,
    });
  });

  it("collapses probes, Git spawns, notifications, and turn-completion bursts to O(1) across 10 and 100 threads sharing a worktree", async () => {
    const prHeadShas = ["a", "b", "c"].map((digit) => digit.repeat(40));
    const publishedPr = (number: number, headSha: string): PrSummary => ({
      provider: "github.com",
      number,
      org: "pwrdrvr",
      repo: "PwrAgent",
      state: "passing",
      lifecycleState: "open",
      headSha,
      url: `https://github.com/pwrdrvr/PwrAgent/pull/${number}`,
    });

    const runTopology = async (size: number) => {
      const sharedPath = "/worktrees/shared-checkout";
      const otherPath = "/worktrees/other-checkout";
      const db = openInMemoryStateDb();
      const gitCalls: Array<{ cwd: string; args: string[]; input?: string }> = [];
      let numstatGate: Promise<void> | undefined;
      let releaseNumstat: (() => void) | undefined;
      const runGit = async (
        cwd: string,
        args: string[],
        _env?: NodeJS.ProcessEnv,
        input?: string,
      ): Promise<string> => {
        gitCalls.push({ cwd, args, input });
        if (args.includes("--numstat")) {
          await numstatGate;
          return "5509\t0\tsrc/kernel.cu\n";
        }
        if (args.includes("status")) return " M src/kernel.cu\0";
        if (args[1] === "remote" && args[2] === "--verbose") {
          return "origin\thttps://github.com/fixture/repo (fetch)\n";
        }
        if (args.includes("rev-list")) return "0\n";
        throw new Error(`unexpected git invocation: ${args.join(" ")}`);
      };
      const probesOf = (cwd: string): number =>
        gitCalls.filter((call) => call.cwd === cwd && call.args.includes("--numstat")).length;

      const sharedThreads: Array<AppServerThreadSummary & { prs?: PrSummary[] }> = Array.from(
        { length: size },
        (_unused, index) => ({
          ...activeWorkingStateThread({ worktreePath: sharedPath }),
          id: `thread-shared-${index}`,
          ...(prHeadShas[index]
            ? { prs: [publishedPr(index + 1, prHeadShas[index])] }
            : {}),
        }),
      );
      const threads = [
        ...sharedThreads,
        { ...activeWorkingStateThread({ worktreePath: otherPath }), id: "thread-other" },
      ];

      const registry = createTestDesktopBackendRegistry({
        codexClient: new MockBackendClient({ threads: [] }),
        gitWorkingStateService: new GitWorkingStateService({ runGit }),
        overlayStore: new SqliteOverlayStore(db),
      });
      const updatedPaths: string[] = [];
      const unsubscribe = registry.onEvent((event) => {
        if (event.notification.method === "navigation/threadGitWorkingState/updated") {
          updatedPaths.push(
            (event.notification.params as { worktreePath: string }).worktreePath,
          );
        }
      });

      try {
        await expect(registry.refreshThreadGitWorkingStates(threads)).resolves.toEqual({
          scheduledCount: 2,
        });
        await expectEventually(async () => updatedPaths.length, 2);

        const sharedWorktreeProbes = probesOf(sharedPath);
        const otherWorktreeProbes = probesOf(otherPath);
        const sharedWorktreeGitSpawns = gitCalls.filter((call) => call.cwd === sharedPath).length;
        const sharedWorktreeNotifications = updatedPaths.filter((p) => p === sharedPath).length;

        // Warm repeat refresh requests across N threads must schedule 0 additional probes.
        await new Promise((resolve) => setTimeout(resolve, 0));
        let warmRescheduledCount = 0;
        for (let request = 0; request < size; request += 1) {
          const next = await registry.refreshThreadGitWorkingStates(threads);
          warmRescheduledCount += next.scheduledCount;
        }

        // Burst of N turn completions while first probe is in flight collapses to 2 probes total.
        numstatGate = new Promise<void>((resolve) => {
          releaseNumstat = resolve;
        });
        registry.invalidateWorktreeWorkingState(sharedPath);
        expect(registry.scheduleWorktreeGitWorkingStateRefresh({ worktreePath: sharedPath })).toBe(true);
        await expectEventually(async () => probesOf(sharedPath), sharedWorktreeProbes + 1);
        for (let request = 1; request < size; request += 1) {
          registry.invalidateWorktreeWorkingState(sharedPath);
          expect(registry.scheduleWorktreeGitWorkingStateRefresh({ worktreePath: sharedPath })).toBe(false);
        }
        releaseNumstat?.();
        await expectEventually(async () => probesOf(sharedPath), sharedWorktreeProbes + 2);
        await new Promise((resolve) => setTimeout(resolve, 50));
        const turnCompletionBurstProbes = probesOf(sharedPath) - sharedWorktreeProbes;

        return {
          otherWorktreeProbes,
          sharedWorktreeGitSpawns,
          sharedWorktreeNotifications,
          sharedWorktreeProbes,
          turnCompletionBurstProbes,
          warmRescheduledCount,
        };
      } finally {
        releaseNumstat?.();
        unsubscribe();
        await registry.close();
        db.close();
      }
    };

    const small = await runTopology(10);
    const large = await runTopology(100);

    expectProcessFanoutBudget({
      scenario: "shared-worktree-working-state-10x",
      note: "10 threads sharing 1 worktree + 1 separate worktree: initial round, 10 warm refreshes, and 10-thread turn-completion burst",
      counts: small,
    });
    expectProcessFanoutBudget({
      scenario: "shared-worktree-working-state-100x",
      note: "100 threads sharing 1 worktree + 1 separate worktree: initial round, 100 warm refreshes, and 100-thread turn-completion burst",
      counts: large,
    });

    expectSubquadraticScaling({
      name: "shared worktree probes per round",
      smallN: 10,
      largeN: 100,
      smallCount: small.sharedWorktreeProbes,
      largeCount: large.sharedWorktreeProbes,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "shared worktree Git spawns per round",
      smallN: 10,
      largeN: 100,
      smallCount: small.sharedWorktreeGitSpawns,
      largeCount: large.sharedWorktreeGitSpawns,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "shared worktree update notifications",
      smallN: 10,
      largeN: 100,
      smallCount: small.sharedWorktreeNotifications,
      largeCount: large.sharedWorktreeNotifications,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "shared worktree turn-completion burst probes",
      smallN: 10,
      largeN: 100,
      smallCount: small.turnCompletionBurstProbes,
      largeCount: large.turnCompletionBurstProbes,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "shared worktree warm repeat rescheduled count",
      smallN: 10,
      largeN: 100,
      smallCount: small.warmRescheduledCount,
      largeCount: large.warmRescheduledCount,
      maxRatio: 1,
    });
  });
});
