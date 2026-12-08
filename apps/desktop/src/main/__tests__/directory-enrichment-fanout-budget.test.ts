import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AppServerThreadSummary } from "@pwragent/shared/contracts/normalized-app-server";
import * as gitExecutable from "../app-server/git-executable";
import { createThreadDirectoryEnricher } from "../app-server/thread-directory-enricher";
import { CodexAppServerClient } from "../codex-app-server/desktop-client";
import {
  expectProcessFanoutBudget,
  expectSubquadraticScaling,
} from "./fixtures/process-fanout-budget";

const fsProbes = vi.hoisted(() => ({
  stat: 0,
  realpath: 0,
  access: 0,
  readFile: 0,
  reset() {
    this.stat = 0;
    this.realpath = 0;
    this.access = 0;
    this.readFile = 0;
  },
  total() {
    return this.stat + this.realpath + this.access + this.readFile;
  },
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    stat: (...args: Parameters<typeof actual.stat>) => {
      fsProbes.stat += 1;
      return actual.stat(...args);
    },
    realpath: (...args: Parameters<typeof actual.realpath>) => {
      fsProbes.realpath += 1;
      return actual.realpath(...args);
    },
    access: (...args: Parameters<typeof actual.access>) => {
      fsProbes.access += 1;
      return actual.access(...args);
    },
    readFile: (...args: Parameters<typeof actual.readFile>) => {
      fsProbes.readFile += 1;
      return actual.readFile(...args);
    },
  };
});

describe("directory enrichment fanout budgets (10x / 100x topologies)", () => {
  it("keeps directory enrichment warm bursts, repeated listings, branch changes, and thread deduplication O(1) at 10x and 100x", async () => {
    const runTopology = async (size: number) => {
      const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pwragent-enrichment-budget-")));
      const repo = path.join(root, "repo");
      await mkdir(path.join(repo, ".git"), { recursive: true });
      await writeFile(path.join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");

      let branch = "main";
      let gitSpawns = 0;
      const gitSpy = vi.spyOn(gitExecutable, "runGitCommand").mockImplementation(async (cwd, args) => {
        gitSpawns += 1;
        const stdout = args.includes("--show-toplevel")
          ? cwd
          : args.includes("--porcelain")
            ? `worktree ${repo}\nworktree ${cwd}\n`
            : branch;
        return { stdout, stderr: "" };
      });

      try {
        // 1. Cold read must invoke filesystem probes (self-verifies fsProbes mock wiring),
        // then N sequential burst reads within the admission window -> 0 Git & 0 fs probes.
        const burstEnrich = createThreadDirectoryEnricher({ now: () => 1_000 });
        fsProbes.reset();
        const firstBurst = await burstEnrich(repo, "thread-list");
        expect(fsProbes.total()).toBeGreaterThan(0);

        fsProbes.reset();
        gitSpawns = 0;
        for (let index = 0; index < size; index += 1) {
          expect(await burstEnrich(repo, "thread-list")).toEqual(firstBurst);
        }
        const warmBurstGitSpawns = gitSpawns;
        const warmBurstFilesystemProbes = fsProbes.total();

        // 2. Repeated listings across days (past admission window, unchanged HEAD) -> 0 Git.
        let now = 1_000;
        const listingEnrich = createThreadDirectoryEnricher({ now: () => now });
        const firstListing = await listingEnrich(repo, "thread-list");
        gitSpawns = 0;
        for (let round = 1; round <= size; round += 1) {
          now += 86_400_000;
          expect(await listingEnrich(repo, "thread-list")).toEqual(firstListing);
        }
        const warmRepeatedListingsGitSpawns = gitSpawns;

        // 3. Single external HEAD branch change -> strictly 1 rev-parse spawn.
        now += 86_400_000;
        branch = "feature/changed";
        await writeFile(path.join(repo, ".git", "HEAD"), `ref: refs/heads/${branch}\n`);
        gitSpawns = 0;
        const afterBranchChange = await listingEnrich(repo, "thread-list");
        expect(afterBranchChange.observedGitBranch).toBe(branch);
        const branchChangeGitSpawns = gitSpawns;

        // 4. CodexAppServerClient.enrichThreadDirectories deduplicates N threads across 2 unique directories.
        const threadDirectoryEnricher = vi.fn(async () => ({ linkedDirectories: [] }));
        const client = new CodexAppServerClient({ command: "codex", threadDirectoryEnricher });
        const threads: AppServerThreadSummary[] = Array.from({ length: size }, (_unused, index) => ({
          id: `thread-${index}`,
          title: `Thread ${index}`,
          titleSource: "explicit",
          source: "codex",
          projectKey: index % 2 === 0 ? "/repos/alpha" : "/repos/beta",
          linkedDirectories: [],
        }));
        try {
          const enriched = await client.enrichThreadDirectories(threads);
          expect(enriched).toHaveLength(size);
        } finally {
          await client.close();
        }
        const listingEnricherCalls = threadDirectoryEnricher.mock.calls.length;

        return {
          branchChangeGitSpawns,
          listingEnricherCalls,
          warmBurstFilesystemProbes,
          warmBurstGitSpawns,
          warmRepeatedListingsGitSpawns,
        };
      } finally {
        gitSpy.mockRestore();
        await rm(root, { recursive: true, force: true });
      }
    };

    const small = await runTopology(10);
    const large = await runTopology(100);

    expectProcessFanoutBudget({
      scenario: "directory-enrichment-10x",
      note: "10 burst reads, 10 daily listings, 1 HEAD switch, and 10 threads across 2 unique directories",
      counts: small,
    });
    expectProcessFanoutBudget({
      scenario: "directory-enrichment-100x",
      note: "100 burst reads, 100 daily listings, 1 HEAD switch, and 100 threads across 2 unique directories",
      counts: large,
    });

    expectSubquadraticScaling({
      name: "directory enrichment warm burst Git spawns",
      smallN: 10,
      largeN: 100,
      smallCount: small.warmBurstGitSpawns,
      largeCount: large.warmBurstGitSpawns,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "directory enrichment warm burst filesystem probes",
      smallN: 10,
      largeN: 100,
      smallCount: small.warmBurstFilesystemProbes,
      largeCount: large.warmBurstFilesystemProbes,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "directory enrichment repeated listing Git spawns",
      smallN: 10,
      largeN: 100,
      smallCount: small.warmRepeatedListingsGitSpawns,
      largeCount: large.warmRepeatedListingsGitSpawns,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "directory enrichment branch change Git spawns",
      smallN: 10,
      largeN: 100,
      smallCount: small.branchChangeGitSpawns,
      largeCount: large.branchChangeGitSpawns,
      maxRatio: 1,
    });
    expectSubquadraticScaling({
      name: "directory enrichment unique-directory deduplication calls",
      smallN: 10,
      largeN: 100,
      smallCount: small.listingEnricherCalls,
      largeCount: large.listingEnricherCalls,
      maxRatio: 1,
    });
  });
});
