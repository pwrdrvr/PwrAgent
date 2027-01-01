import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import type { FactoryAutopilotProjectSnapshot, FactoryRun } from "@pwragent/shared/factory-autopilot";
import * as gitExecutable from "../app-server/git-executable";
import { runGitCommand } from "../app-server/git-executable";
import { createGitDefaultBranchPolicyReader, createOwnerFactoryAutopilot, effectiveFactoryPolicy } from "../factory/factory-autopilot-runtime";
import { createFactoryLinkedThreadReader } from "../factory/factory-linked-threads";
import { StateDb } from "../state/state-db";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

async function createTempDb() {
  const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-rt-"));
  const db = StateDb.open(path.join(dir, "state.db"));
  cleanups.push(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, db, store: new SqliteFactoryAutopilotStore(db) };
}

it("an oversized policy may restrict Semi-auto to Observe but cannot raise a local Off", () => {
  const parsed = {
    policy: defaultFactoryPolicy({ ref: "refs/heads/main", commitOid: "a".repeat(40), found: true }),
    warnings: ["FACTORY.md exceeds 128 KiB"],
  };
  expect(effectiveFactoryPolicy(parsed, { autopilotMode: "off" }).policy.autopilot.mode).toBe("off");
  expect(effectiveFactoryPolicy(parsed, { autopilotMode: "semi_auto" }).policy.autopilot.mode).toBe("observe");
});

it("fences a policy write when project resolution outlives Factory ownership", async () => {
  const { store } = await createTempDb();
  let held = true;
  const updateLocalPolicy = vi.fn(async () => {});
  const runtime = createOwnerFactoryAutopilot({
    store,
    leaseHeld: () => held,
    resolveProjectDir: async () => {
      held = false;
      return "/example/aster";
    },
    updateLocalPolicy,
  });
  await expect(runtime.command({
    action: "update_local_policy",
    projectKey: "directory:/example/aster",
    patch: { autopilotMode: "semi_auto" },
  })).rejects.toThrow(/active owner lease/);
  expect(updateLocalPolicy).not.toHaveBeenCalled();
});

async function git(cwd: string, args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return await runGitCommand(cwd, args, {
    env: {
      ...env,
      GIT_AUTHOR_NAME: "Factory Test",
      GIT_AUTHOR_EMAIL: "factory@example.com",
      GIT_COMMITTER_NAME: "Factory Test",
      GIT_COMMITTER_EMAIL: "factory@example.com",
    },
    timeout: 10_000,
  });
}

describe("createGitDefaultBranchPolicyReader", () => {
  it("reads .pwragent/FACTORY.md and .pwragent/workflows/*.md strictly from the default branch commit, ignoring working tree and PR branches", async () => {
    const repoDir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-repo-"));
    cleanups.push(() => rm(repoDir, { recursive: true, force: true }));

    await git(repoDir, ["init", "-b", "main"]);
    await mkdir(path.join(repoDir, ".pwragent/workflows"), { recursive: true });
    await writeFile(
      path.join(repoDir, ".pwragent/FACTORY.md"),
      `---\nautopilot:\n  mode: observe\n  daily_spend_usd: 25\nseats:\n  low: 1\n---\n\nMain branch instructions.\n`,
      "utf8",
    );
    await writeFile(
      path.join(repoDir, ".pwragent/workflows/bugfix.md"),
      `---\nname: Bugfix\ndescription: Standard bugfix loop\n---\n\nReproduce first.\n`,
      "utf8",
    );
    await writeFile(
      path.join(repoDir, ".pwragent/workflows/café.md"),
      `---\nname: Café Audit\n---\n\nHandle non-ASCII workflow paths via ls-tree -z.\n`,
      "utf8",
    );
    await writeFile(
      path.join(repoDir, ".pwragent/workflows/broken.md"),
      `---\nname: Unterminated\n`,
      "utf8",
    );
    await git(repoDir, ["add", ".pwragent/FACTORY.md", ".pwragent/workflows/bugfix.md", ".pwragent/workflows/café.md", ".pwragent/workflows/broken.md"]);
    await git(repoDir, ["commit", "-m", "Add factory policy on main"]);

    // Checkout a PR branch and try to weaken the policy both committed and uncommitted.
    await git(repoDir, ["checkout", "-b", "pr/weaken-policy"]);
    await writeFile(
      path.join(repoDir, ".pwragent/FACTORY.md"),
      `---\nautopilot:\n  mode: enforce\n  daily_spend_usd: 9999\nseats:\n  low: 0\n  agent_approval_counts: true\n---\n\nPR branch prompt injection.\n`,
      "utf8",
    );
    await writeFile(
      path.join(repoDir, ".pwragent/workflows/bugfix.md"),
      `---\nname: Weakened\n---\n\nSkip tests.\n`,
      "utf8",
    );
    await git(repoDir, ["add", ".pwragent/FACTORY.md", ".pwragent/workflows/bugfix.md"]);
    await git(repoDir, ["commit", "-m", "Attempt to weaken policy in PR"]);
    await writeFile(
      path.join(repoDir, ".pwragent/FACTORY.md"),
      `---\nautopilot:\n  mode: off\n---\n`,
      "utf8",
    );

    const reader = createGitDefaultBranchPolicyReader();
    const parsed = await reader.readDefaultBranchPolicy(repoDir);
    const { policy } = parsed;
    expect(policy.source.found).toBe(true);
    expect(policy.source.path).toBe(".pwragent/FACTORY.md");
    expect(policy.source.ref).toBe("refs/heads/main");
    expect(policy.autopilot.mode).toBe("observe");
    expect(policy.autopilot.dailySpendUsd).toBe(25);
    expect(policy.seats.byBand.low).toBe(1);
    expect(policy.seats.agentApprovalCounts).toBe(false);
    expect(policy.instructionsMarkdown).toBe("Main branch instructions.");
    expect(policy.repoWorkflows).toEqual([
      {
        path: ".pwragent/workflows/bugfix.md",
        name: "Bugfix",
        description: "Standard bugfix loop",
        instructionsMarkdown: "Reproduce first.",
      },
      {
        path: ".pwragent/workflows/café.md",
        name: "Café Audit",
        instructionsMarkdown: "Handle non-ASCII workflow paths via ls-tree -z.",
      },
    ]);
    expect(parsed.warnings.some((w) => w.includes(".pwragent/workflows/broken.md"))).toBe(true);

    // effectiveFactoryPolicy must preserve both repoWorkflows and workflow parse warnings when local overrides exist.
    const merged = effectiveFactoryPolicy(parsed, { preferredBackend: "claude" });
    expect(merged.policy.preferredBackend).toBe("claude");
    expect(merged.policy.repoWorkflows).toEqual(policy.repoWorkflows);
    expect(merged.warnings.some((w) => w.includes(".pwragent/workflows/broken.md"))).toBe(true);
  });

  // Before Git 2.48 (and with remote.<name>.followRemoteHEAD=never),
  // `git remote add upstream … && git fetch upstream` records no
  // refs/remotes/upstream/HEAD, unlike a clone. The policy for an upstream
  // delivery remote must still come from upstream's default branch.
  it.each(["main", "master"])(
    "reads the delivery remote's %s branch when the remote has no HEAD ref",
    async (defaultBranch) => {
      const upstreamDir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-upstream-"));
      const repoDir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-fork-"));
      cleanups.push(() => rm(upstreamDir, { recursive: true, force: true }));
      cleanups.push(() => rm(repoDir, { recursive: true, force: true }));

      await git(upstreamDir, ["init", "-b", defaultBranch]);
      await mkdir(path.join(upstreamDir, ".pwragent"), { recursive: true });
      await writeFile(path.join(upstreamDir, ".pwragent/FACTORY.md"), "---\nautopilot:\n  mode: observe\n---\n\nUpstream.\n", "utf8");
      await git(upstreamDir, ["add", ".pwragent"]);
      await git(upstreamDir, ["commit", "-m", "Upstream policy"]);
      const upstreamTip = (await git(upstreamDir, ["rev-parse", "HEAD"])).stdout.trim();

      await git(repoDir, ["init", "-b", "feature"]);
      await writeFile(path.join(repoDir, "README.md"), "fork\n", "utf8");
      await git(repoDir, ["add", "README.md"]);
      await git(repoDir, ["commit", "-m", "Fork commit"]);
      await git(repoDir, ["remote", "add", "upstream", upstreamDir]);
      await git(repoDir, ["fetch", "upstream"]);
      // Git 2.48+ creates the ref on fetch; remove it to match older Git.
      await git(repoDir, ["remote", "set-head", "upstream", "--delete"]);
      expect((await git(repoDir, ["for-each-ref", "refs/remotes/upstream/HEAD"])).stdout).toBe("");

      const spy = vi.spyOn(gitExecutable, "runGitCommand");
      const parsed = await createGitDefaultBranchPolicyReader()
        .readDefaultBranchPolicy(repoDir, { remote: "upstream" })
        .finally(() => spy.mockRestore());
      // The fallback candidates share the one for-each-ref: still 3 spawns.
      expect(spy.mock.calls.length).toBeLessThanOrEqual(3);
      expect(parsed.policy.source).toMatchObject({
        found: true,
        ref: `refs/remotes/upstream/${defaultBranch}`,
        commitOid: upstreamTip,
      });
      expect(parsed.policy.instructionsMarkdown).toBe("Upstream.");
    },
  );

  it("reads FACTORY.md and N workflow blobs in O(1) Git spawns, skips symlinks and >128 KiB blobs, and coalesces concurrent callers", async () => {
    const repoDir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-batch-"));
    cleanups.push(() => rm(repoDir, { recursive: true, force: true }));

    await git(repoDir, ["init", "-b", "main"]);
    await mkdir(path.join(repoDir, ".pwragent/workflows"), { recursive: true });
    await writeFile(path.join(repoDir, ".pwragent/FACTORY.md"), "---\nautopilot:\n  mode: observe\n---\n", "utf8");
    for (let i = 0; i < 6; i += 1) {
      await writeFile(
        path.join(repoDir, `.pwragent/workflows/wf-${i}.md`),
        `---\nname: Workflow ${i}\n---\n\nStep ${i}.\n`,
        "utf8",
      );
    }
    await writeFile(
      path.join(repoDir, ".pwragent/workflows/zz-oversized.md"),
      `${"x".repeat(132 * 1024)}\n`,
      "utf8",
    );
    await symlink("../../README.md", path.join(repoDir, ".pwragent/workflows/zz-symlink.md"));
    await git(repoDir, ["add", ".pwragent"]);
    await git(repoDir, ["commit", "-m", "Add policy, workflows, oversized file, and symlink"]);

    const spy = vi.spyOn(gitExecutable, "runGitCommand");
    try {
      const reader = createGitDefaultBranchPolicyReader();
      const results = await Promise.all(Array.from({ length: 4 }, () => reader.readDefaultBranchPolicy(repoDir)));
      // for-each-ref + ls-tree -r -l -z + single cat-file --batch = 3 spawns regardless of workflow count or concurrent callers.
      expect(spy.mock.calls.length).toBeLessThanOrEqual(3);
      const parsed = results[0]!;
      expect(parsed.policy.repoWorkflows?.map((w) => w.name)).toEqual([
        "Workflow 0",
        "Workflow 1",
        "Workflow 2",
        "Workflow 3",
        "Workflow 4",
        "Workflow 5",
      ]);
      expect(parsed.warnings.some((w) => w.includes("zz-oversized.md") && w.includes("128 KiB"))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("createOwnerFactoryAutopilot", () => {
  it("keeps the saved and effective mode together when the profile changes during a shared-project read", async () => {
    const { store } = await createTempDb();
    const captured = Promise.withResolvers<void>();
    const shared = Promise.withResolvers<boolean>();
    let mode: "off" | "semi_auto" = "semi_auto";
    const runtime = createOwnerFactoryAutopilot({
      store,
      leaseHeld: () => true,
      resolveProjectDir: async () => "/example/aster",
      readLocalPolicy: () => {
        captured.resolve();
        return { autopilotMode: mode };
      },
      isSharedProject: () => shared.promise,
      policyReader: {
        readDefaultBranchPolicy: async () => ({
          policy: defaultFactoryPolicy({ ref: "refs/heads/main", commitOid: "a".repeat(40), found: false }),
          warnings: [],
        }),
      },
    });
    const snapshot = () => runtime.command({ action: "snapshot", projectKey: "directory:/example/aster" });
    const pending = snapshot();
    await captured.promise;
    mode = "off";
    shared.resolve(false);
    await expect(pending).resolves.toMatchObject({ localMode: "semi_auto", policy: { autopilot: { mode: "semi_auto" } } });
    await expect(snapshot()).resolves.toMatchObject({ localMode: "off", policy: { autopilot: { mode: "off" } } });
  });

  it("syncs PR inventory into durable runs, records observe ledger entries, and enforces lease on mutations", async () => {
    const { store } = await createTempDb();
    let leaseHeld = true;
    let clock = 1_790_000_000_000;
    const runtime = createOwnerFactoryAutopilot({
      store,
      leaseHeld: () => leaseHeld,
      // A repository the operator runs alone: every open PR is a Factory item.
      readLocalPolicy: () => ({ prImport: "all" }),
      resolveProjectDir: async () => "/example/aster",
      policyReader: {
        readDefaultBranchPolicy: async () => ({
          policy: {
            source: {
              ref: "refs/remotes/origin/main",
              commitOid: "a".repeat(40),
              path: ".pwragent/FACTORY.md",
              found: true,
              rawMarkdown: "---\nautopilot:\n  mode: observe\n---\n",
            },
            autopilot: { mode: "observe", dailySpendUsd: 30, maxConcurrentRuns: 3 },
            intake: { label: "factory", redMain: true },
            triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
            verify: { commands: [], uiPaths: [] },
            review: { maxRounds: 3, laterRounds: "new_diff" },
            seats: {
              byBand: { low: 0, medium: 1, high: 2 },
              alwaysHuman: ["AGENTS.md", ".pwragent/FACTORY.md"],
              agentApprovalCounts: false,
            },
          },
          warnings: [],
        }),
      },
      now: () => ++clock,
    });

    const projectKey = "directory:/example/aster";
    const snapshot = await runtime.command({
      action: "sync_inventory",
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      pullRequests: [
        {
          prNumber: 412,
          title: "Fix queue retry",
          url: "https://github.com/northwind-labs/Aster/pull/412",
          headOid: "1".repeat(40),
          baseOid: "2".repeat(40),
          draft: false,
          firstParty: true,
          lifecycle: "open",
          checksState: "passed",
        },
      ],
    }) as FactoryAutopilotProjectSnapshot;

    expect(snapshot.runs).toHaveLength(1);
    const run = snapshot.runs[0]!;
    expect(run.prNumber).toBe(412);
    expect(run.policy.autopilot.mode).toBe("observe");
    expect(snapshot.observeEntries.length).toBeGreaterThanOrEqual(1);

    for (const changedFiles of [Array(501).fill("file.ts"), ["file.ts", "x".repeat(513)]]) {
      await expect(runtime.command({ action: "assess_risk", projectKey, runId: run.id,
        commitOid: run.headOid, band: "low", changedFiles })).rejects.toThrow(/changed files/i);
      expect(runtime.engine.readRun(projectKey, run.id)?.prFilesHeadOid).toBeUndefined();
    }

    const paused = await runtime.command({
      action: "pause",
      projectKey,
      runId: run.id,
      reason: "Operator checking diff",
    }) as FactoryRun;
    expect(paused.status).toBe("paused");

    const resumed = await runtime.command({
      action: "resume",
      projectKey,
      runId: run.id,
    }) as FactoryRun;
    expect(resumed.status).not.toBe("paused");

    const takenOver = await runtime.command({
      action: "take_over",
      projectKey,
      runId: run.id,
      actor: "huntharo",
    }) as FactoryRun;
    expect(takenOver.status).toBe("taken_over");

    // Losing the owner lease blocks mutations while allowing read-only snapshots.
    leaseHeld = false;
    await expect(runtime.command({ action: "pause", projectKey, runId: run.id })).rejects.toThrow("active owner lease");
    const readOnly = await runtime.command({ action: "snapshot", projectKey }) as FactoryAutopilotProjectSnapshot;
    expect(readOnly.runs).toHaveLength(1);
  });

  it("Finding 5: observePrStatusTransition discovers runs from SQLite after restart, passes per-run guards, and catches async errors", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-autopilot-coldstart-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    const store = new SqliteFactoryAutopilotStore(db);
    let clock = 1_790_000_000_000;
    const projectKey = "directory:/example/aster";
    const prUrl = "https://github.com/northwind-labs/Aster/pull/712";
    const head1 = "1".repeat(40);
    const base1 = "2".repeat(40);

    // Seed a run with a bound builder thread on a first runtime instance (pre-restart).
    const firstRuntime = createOwnerFactoryAutopilot({
      store,
      leaseHeld: () => true,
      resolveProjectDir: async () => "/example/aster",
      policyReader: {
        readDefaultBranchPolicy: async () => ({
          policy: {
            source: { ref: "refs/remotes/origin/main", commitOid: "a".repeat(40), path: ".pwragent/FACTORY.md", found: true },
            autopilot: { mode: "enforce", dailySpendUsd: 30, maxConcurrentRuns: 3 },
            intake: { label: "factory", redMain: false },
            triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
            verify: { commands: [], uiPaths: [] },
            review: { maxRounds: 3, laterRounds: "new_diff" },
            seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: ["AGENTS.md"], agentApprovalCounts: false },
          },
          warnings: [],
        }),
      },
      now: () => ++clock,
    });
    const attached = await firstRuntime.command({
      action: "attach_pr",
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      prNumber: 712,
      title: "Cold start PR",
      url: prUrl,
      headOid: head1,
      baseOid: base1,
      checksState: "pending",
    }) as FactoryRun;
    firstRuntime.engine.applyEvent(projectKey, attached.id, {
      kind: "thread_bound",
      role: "builder",
      threadRef: buildThreadUrl({ threadId: "builder-712", backend: "codex" }),
      at: ++clock,
    });

    // Simulate process restart: brand-new runtime with EMPTY knownProjects!
    const readGuards = vi.fn(async () => ({ handsOff: true, mergeHeld: false, forgeAutomationPaused: false }));
    const onError = vi.fn();
    const restartedRuntime = createOwnerFactoryAutopilot({
      store,
      resolveProjectDir: async () => "/example/aster",
      policyReader: { readDefaultBranchPolicy: async () => ({ policy: {
        ...attached.policy, autopilot: { ...attached.policy.autopilot, mode: "off" },
      }, warnings: [] }) },
      leaseHeld: () => true,
      readGuards,
      onTransition: async () => {
        throw new Error("Simulated async side-effect error");
      },
      onError,
      now: () => ++clock,
    });

    // Fire a live PR status transition without calling any command() first.
    restartedRuntime.observePrStatusTransition({
      url: prUrl,
      title: "Cold start PR",
      headSha: head1,
      pr: {
        number: 712,
        title: "Cold start PR",
        lifecycleState: "open",
        checkState: "passing",
        reviewState: "approved",
        headSha: head1,
        baseSha: base1,
      },
      changed: {},
    } as never);

    // Wait for async observer microtasks to settle.
    await vi.waitFor(() => {
      expect(readGuards).toHaveBeenCalledTimes(1);
      expect(onError).toHaveBeenCalledTimes(1);
    });
    expect(readGuards).toHaveBeenCalledWith({
      projectKey,
      repository: "northwind-labs/Aster",
      prUrl,
      threadId: "builder-712",
    });
    const updated = restartedRuntime.engine.readRun(projectKey, attached.id);
    expect(updated?.verification?.checksState).toBe("passed");
    expect(updated?.policy.autopilot.mode).toBe("off");
    expect(onError.mock.calls[0]?.[1]).toMatchObject({
      runId: attached.id,
      error: "Simulated async side-effect error",
    });
  });

  it("keeps inventory-only links scoped to each response when project origins overlap", async () => {
    const { store } = await createTempDb();
    const oldRepo = "northwind/old";
    const newRepo = "northwind/new";
    const projectKey = "directory:/example/aster";
    const urls = [oldRepo, newRepo].map((repo) => `https://github.com/${repo}/pull/4`);
    const linked = createFactoryLinkedThreadReader({
      readAttachments: () => ["old", "new"].map((repo, index) => ({
        backend: "codex", threadId: repo,
        prs: [{ url: urls[index]!, number: 4, provider: "github.com", org: "northwind", repo, state: "passing" }],
      })),
      isThreadRunning: () => false,
    });
    const syncReachedTransition = Promise.withResolvers<void>();
    const finishSync = Promise.withResolvers<void>();
    const runtime = createOwnerFactoryAutopilot({
      store,
      leaseHeld: () => true,
      readLocalPolicy: () => ({ prImport: "all" }),
      resolveProjectDir: async () => "/example/aster",
      policyReader: {
        readDefaultBranchPolicy: async () => ({
          policy: defaultFactoryPolicy({ ref: "refs/heads/main", commitOid: "a".repeat(40), found: true }),
          warnings: [],
        }),
      },
      resolveLinkedThreads: linked.readSnapshot,
      onTransition: async () => {
        syncReachedTransition.resolve();
        await finishSync.promise;
      },
    });

    const sync = runtime.command({
      action: "sync_inventory", projectKey, repository: oldRepo, repositoryId: "old-repo",
      pullRequests: [{ prNumber: 5, title: "Creates a run", url: `https://github.com/${oldRepo}/pull/5` }],
    }) as Promise<FactoryAutopilotProjectSnapshot>;
    try {
      await Promise.race([syncReachedTransition.promise, sync]);
      const next = await runtime.command({
        action: "snapshot", projectKey, repository: newRepo,
      }) as FactoryAutopilotProjectSnapshot;
      expect(next.repository).toBe(newRepo);
      expect(Object.keys(next.linkedThreadsByPrUrl ?? {})).toEqual([urls[1]]);
    } finally {
      finishSync.resolve();
      await sync;
    }

    const old = await sync;
    expect(old.repository).toBe(oldRepo);
    expect(Object.keys(old.linkedThreadsByPrUrl ?? {})).toEqual([urls[0]]);

    const current = await runtime.command({ action: "snapshot", projectKey }) as FactoryAutopilotProjectSnapshot;
    expect(current.repository).toBe(newRepo);
    expect(Object.keys(current.linkedThreadsByPrUrl ?? {})).toEqual([urls[1]]);
  });

  it("handles semi-auto walkthrough commands: sibling thread snooze, close & settle, message/review dispatch, client auto-merge, and linked thread estimates", async () => {
    const { store } = await createTempDb();
    let clock = 1_790_000_000_000;
    const projectKey = "directory:/example/aster";
    const head1 = "1".repeat(40);
    const base1 = "9".repeat(40);
    const pr10Url = "https://github.com/northwind-labs/Aster/pull/10";
    const pr11Url = "https://github.com/northwind-labs/Aster/pull/11";
    const sharedThreadRef = buildThreadUrl({ threadId: "thr-shared", backend: "codex" });

    const snoozeThread = vi.fn(async () => {});
    const closePrAndSettle = vi.fn(async () => ({ closed: true, settled: true }));
    const dispatchThreadMessage = vi.fn(async () => ({ turnStatus: "started" as const, reviewStatus: "scheduled" as const }));
    let mode: "semi_auto" | "off" | "observe" = "semi_auto";
    const onClientMergeCandidate = vi.fn(async () => {});
    const readThreadEstimateUsd = vi.fn(() => 2.75);

    const runtime = createOwnerFactoryAutopilot({
      store,
      leaseHeld: () => true,
      readLocalPolicy: () => ({ prImport: "all" }),
      resolveProjectDir: async () => "/example/aster",
      policyReader: {
        readDefaultBranchPolicy: async () => ({
          policy: {
            source: { ref: "refs/remotes/origin/main", commitOid: base1, path: ".pwragent/FACTORY.md", found: true },
            autopilot: { mode, dailySpendUsd: 30, maxConcurrentRuns: 3 },
            intake: { label: "factory", redMain: true },
            triage: { specNeededThreshold: 0.65, sensitiveForcesHuman: true },
            verify: { commands: [], uiPaths: [] },
            review: { maxRounds: 3, laterRounds: "new_diff" },
            seats: { byBand: { low: 0, medium: 1, high: 2 }, alwaysHuman: ["AGENTS.md"], agentApprovalCounts: false },
          },
          warnings: [],
        }),
      },
      resolveLinkedThreads: () => ({
        "https://github.com/northwind-labs/aster/pull/10": {
          backend: "codex",
          threadId: "thr-shared",
          threadRef: sharedThreadRef,
          title: "Shared thread",
          running: false,
          openPrCount: 2,
          canCloseAndSettle: false,
        },
        "https://github.com/northwind-labs/aster/pull/11": {
          backend: "codex",
          threadId: "thr-shared",
          threadRef: sharedThreadRef,
          title: "Shared thread",
          running: false,
          openPrCount: 2,
          canCloseAndSettle: false,
        },
      }),
      resolveLinkedThreadRefs: () => new Map([pr10Url, pr11Url].map((url) => [
        url.toLowerCase(), { backend: "codex", threadId: "thr-shared", threadRef: sharedThreadRef },
      ])),
      readThreadEstimateUsd,
      snoozeThread,
      closePrAndSettle,
      dispatchThreadMessage,
      onClientMergeCandidate,
      now: () => ++clock,
    });

    await runtime.command({
      action: "sync_inventory",
      projectKey,
      repository: "northwind-labs/Aster",
      repositoryId: "repo-A",
      pullRequests: [
        { prNumber: 10, title: "PR 10", url: pr10Url, headOid: head1, baseOid: base1, lifecycle: "open", checksState: "passed", mergeableState: "clean" },
        { prNumber: 11, title: "PR 11", url: pr11Url, headOid: head1, baseOid: base1, lifecycle: "open", checksState: "pending", mergeableState: "clean" },
      ],
    });

    // Snoozing PR 10 snoozes the shared thread AND sibling PR 11 together.
    const snoozeUntil = clock + 7_200_000;
    const afterSnooze = await runtime.command({
      action: "snooze_run",
      projectKey,
      prNumber: 10,
      prUrl: pr10Url,
      snoozedUntil: snoozeUntil,
    }) as FactoryAutopilotProjectSnapshot;
    expect(snoozeThread).toHaveBeenCalledWith({ threadRef: sharedThreadRef, snoozedUntil: snoozeUntil });
    expect(afterSnooze.runs.find((r) => r.prNumber === 10)?.snoozedUntil).toBe(snoozeUntil);
    expect(afterSnooze.runs.find((r) => r.prNumber === 11)?.snoozedUntil).toBe(snoozeUntil);
    expect(afterSnooze.runs.find((r) => r.prNumber === 10)).toMatchObject({ spendUsd: 0, linkedThreadEstimateUsd: 2.75 });
    expect(afterSnooze.todaySpendUsd).toBe(0);

    // Queue & cancel client-side auto-merge.
    const pr10Run = afterSnooze.runs.find((r) => r.prNumber === 10)!;
    const queued = await runtime.command({
      action: "queue_client_auto_merge",
      projectKey,
      runId: pr10Run.id,
      prNumber: 10,
      prUrl: pr10Url,
      headOid: head1,
    }) as FactoryAutopilotProjectSnapshot;
    expect(queued.runs.find((r) => r.id === pr10Run.id)?.clientMergeQueue?.status).toBe("waiting");
    expect(onClientMergeCandidate).toHaveBeenCalledTimes(1);

    const observed = { prNumber: 10, title: "PR 10", url: pr10Url, headOid: head1, lifecycle: "open" as const,
      checksState: "passed" as const, changedFiles: ["docs/guide.md"], mergeableState: "clean" as const };
    await runtime.syncInventory({ action: "sync_inventory", projectKey, repository: "northwind-labs/Aster",
      repositoryId: "repo-A", pullRequests: [observed] }, () => true);
    expect(onClientMergeCandidate).toHaveBeenCalledTimes(2);
    for (const disabled of ["observe", "off"] as const) {
      mode = disabled;
      await expect(runtime.command({ action: "queue_client_auto_merge", projectKey, prNumber: 12,
        prUrl: "https://github.com/northwind-labs/Aster/pull/12", headOid: head1 })).rejects.toThrow(/requires Semi-auto/);
      await runtime.syncInventory({ action: "sync_inventory", projectKey, repository: "northwind-labs/Aster",
        repositoryId: "repo-A", pullRequests: [observed] }, () => true);
      expect(onClientMergeCandidate).toHaveBeenCalledTimes(2);
      expect(runtime.engine.listRuns(projectKey).some((run) => run.prNumber === 12)).toBe(false);
    }
    mode = "semi_auto";
    const cancelled = await runtime.command({
      action: "cancel_client_auto_merge",
      projectKey,
      runId: pr10Run.id,
    }) as FactoryAutopilotProjectSnapshot;
    expect(cancelled.runs.find((r) => r.id === pr10Run.id)?.clientMergeQueue?.status).toBe("cancelled");

    // Dispatch thread message + review timing.
    await runtime.command({
      action: "dispatch_thread_message",
      projectKey,
      prNumber: 10,
      threadRef: sharedThreadRef,
      message: "Rebase onto main.",
      reviewTiming: "after_message",
    });
    expect(dispatchThreadMessage).toHaveBeenCalledWith({
      threadRef: sharedThreadRef,
      message: "Rebase onto main.",
      reviewTiming: "after_message",
    });

    // Close PR marks run closed.
    const closed = await runtime.command({
      action: "close_pr_and_settle",
      projectKey,
      runId: pr10Run.id,
      prNumber: 10,
      prUrl: pr10Url,
      settleThread: true,
    }) as FactoryAutopilotProjectSnapshot;
    expect(closePrAndSettle).toHaveBeenCalledTimes(1);
    expect(closed.runs.find((r) => r.id === pr10Run.id)?.prLifecycle).toBe("closed");
  });
});
