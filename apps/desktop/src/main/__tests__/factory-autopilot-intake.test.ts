import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDuplicateCandidateIndex, findDuplicateCandidates } from "@pwragent/owner-core/factory-autopilot-triage";
import { parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { SqliteFactoryDeliveryLoopStore } from "@pwragent/sqlite-storage/factory-delivery-loop-store";
import { SqliteFactoryWorkItemDagStore } from "@pwragent/sqlite-storage/factory-work-item-dag-store";
import type { ThreadTodo } from "@pwragent/shared/contracts/thread-todos";
import {
  createGitDefaultBranchPolicyReader,
  effectiveFactoryPolicy,
} from "../factory/factory-autopilot-runtime";
import {
  createFactoryDeliveryLoopLinearClient,
  createLinearFactoryTracker,
} from "../factory/factory-delivery-loop-linear";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";
import { createFactoryDeliveryLoopOwnerWiring } from "../factory/factory-delivery-loop-wiring";
import { createDeliveryLoopIntakeTriager } from "../factory/factory-intake-triage";
import { createGithubFactoryTracker } from "../factory/factory-tracker-github";
import { createLocalFactoryTracker } from "../factory/factory-tracker-local";
import type { ForgeRepository } from "../pr-status/forge-tool-contract";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe("Unified multi-tracker intake -> Jev triage -> DAG -> delivery-loop pipeline (PWR-242)", () => {
  it("enrolls a project with NO Linear connection against GitHub Issues, red-main CI, and Local to-dos end to end", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-unified-intake-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    const projectKey = `directory:${dir}`;
    const repo: ForgeRepository = {
      provider: "github",
      host: "github.com",
      owner: "northwind-labs",
      repo: "Aster",
    };

    const appliedLabels: Array<{ url: string; body: unknown }> = [];
    const postedComments: Array<{ url: string; body: unknown }> = [];
    const transitionedStates: Array<{ url: string; body: unknown }> = [];
    const resolvedTodoIds: string[] = [];
    const dispatchedPrompts: Array<{ key: string; prompt: string }> = [];

    const requestGithub = vi.fn(async (
      _repo: ForgeRepository,
      input: {
        method?: string;
        path?: string;
        graphql?: boolean;
        body?: unknown;
      },
    ) => {
      const gqlQuery = typeof (input.body as { query?: unknown } | undefined)?.query === "string"
        ? (input.body as { query: string }).query
        : undefined;
      if (input.graphql && gqlQuery?.includes("openIssues:")) {
        return {
          data: {
            repository: {
              openIssues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "I_gh50",
                    number: 50,
                    title: "Rotate OAuth token refresh",
                    body: "OAuth refresh fails after 24h",
                    url: "https://github.com/northwind-labs/Aster/issues/50",
                    state: "OPEN",
                    stateReason: null,
                    updatedAt: "2026-12-07T09:00:00Z",
                    labels: { nodes: [{ name: "factory" }] },
                    parent: null,
                    subIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
                    blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                  },
                  {
                    id: "I_gh51",
                    number: 51,
                    title: "Fix retry cache TTL",
                    body: "Cache entries expire early",
                    url: "https://github.com/northwind-labs/Aster/issues/51",
                    state: "OPEN",
                    stateReason: null,
                    updatedAt: "2026-12-07T09:01:00Z",
                    labels: { nodes: [{ name: "factory" }] },
                    parent: null,
                    subIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
                    blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                  },
                ],
              },
              closedIssues: {
                pageInfo: { hasNextPage: false },
                nodes: [],
              },
            },
          },
        };
      }
      if (input.path?.includes("/actions/runs")) {
        return {
          workflow_runs: [
            {
              id: 888,
              name: "desktop-ci",
              head_branch: "main",
              head_sha: "abc1234567890",
              status: "completed",
              conclusion: "failure",
              html_url: "https://github.com/northwind-labs/Aster/actions/runs/888",
              updated_at: "2026-12-07T09:02:00Z",
            },
          ],
        };
      }
      if (input.method === "POST" && input.path?.endsWith("/labels")) {
        appliedLabels.push({ url: input.path, body: input.body });
        return {};
      }
      if (input.method === "POST" && input.path?.endsWith("/comments")) {
        postedComments.push({ url: input.path, body: input.body });
        return {};
      }
      if (input.method === "PATCH" && input.path?.includes("/issues/")) {
        transitionedStates.push({ url: input.path, body: input.body });
        return {};
      }
      return {};
    });

    const todos: ThreadTodo[] = [
      {
        id: "todo-local-1",
        backend: "codex",
        threadId: "t-origin",
        kind: "handoff",
        title: "Clean up unused feature flag",
        status: "open",
        createdAt: 1_790_000_000_000,
        updatedAt: 1_790_000_000_000,
        sourceProject: { key: projectKey, label: "Aster", path: dir },
        items: [],
        action: { type: "start_thread", prompt: "Remove dead flag", workMode: "worktree" },
      },
    ];

    const localTracker = createLocalFactoryTracker({
      listTodos: () => todos,
      onTransition: async ({ sourceTodoId, nextState }) => {
        if (sourceTodoId && nextState === "done") resolvedTodoIds.push(sourceTodoId);
      },
    });
    const githubTracker = createGithubFactoryTracker({
      requestGithub: requestGithub as never,
      resolveRepository: async () => repo,
      isGithubEnabled: () => true,
      resolveDefaultBranch: async () => "main",
      now: () => 1_790_000_010_000,
    });

    const triager = createDeliveryLoopIntakeTriager({
      askJev: async (request) => {
        if (request.state.title.includes("OAuth")) {
          // Jev says agent-ready, but sensitive=auth -> code MUST override to needs-human!
          return {
            route: { choice: "agent-ready", probabilities: { "agent-ready": 0.85, "needs-human": 0.15 } },
            kind: { choice: "bug", probabilities: { bug: 0.9 } },
            sensitive: { choice: "auth", probabilities: { auth: 0.93, none: 0.07 } },
            spec_needed: { value: 0.15 },
            answer_only: { value: 0.02 },
          };
        }
        return {
          route: { choice: "agent-ready", probabilities: { "agent-ready": 0.94, "needs-human": 0.04 } },
          kind: { choice: "bug", probabilities: { bug: 0.95 } },
          sensitive: { choice: "none", probabilities: { auth: 0.02, none: 0.98 } },
          spec_needed: { value: 0.12 },
          answer_only: { value: 0.02 },
        };
      },
      now: () => 1_790_000_010_000,
    });

    const dagStore = new SqliteFactoryWorkItemDagStore(db);
    const loopStore = new SqliteFactoryDeliveryLoopStore(db);
    const wiring = createFactoryDeliveryLoopOwnerWiring({
      trackers: {
        local: localTracker,
        github: githubTracker,
        // Intentionally NO linear tracker!
      },
      githubClient: {
        fetchPullRequests: async () => [],
        armAutoMerge: async () => {},
        disarmAutoMerge: async () => {},
      },
      dagStore,
      triageIssue: async ({ issue, existingIssues, specNeededThreshold }) =>
        await triager.triageIssue({ issue, existingIssues, specNeededThreshold }),
      dispatchThread: async ({ issue, prompt }) => {
        dispatchedPrompts.push({ key: issue.key, prompt });
        return {
          threadId: `pwragent://thread/builder-${issue.key}?backend=codex`,
          worktreePath: `/tmp/wt-${issue.key}`,
          reused: false,
        };
      },
      now: () => 1_790_000_010_000,
    });

    const repoPolicy = parseFactoryPolicy(
      [
        "---",
        "intake:",
        "  trackers: [local, github]",
        "  red_main: true",
        "verify:",
        "  commands:",
        "    - pnpm test:unit",
        "---",
        "Always run unit tests before opening a PR.",
      ].join("\n"),
      { ref: "refs/remotes/origin/main", commitOid: "a".repeat(40), found: true },
    );

    const runtime = createFactoryDeliveryLoopRuntime({
      store: loopStore,
      dagStore,
      leaseHeld: () => true,
      readRepoPolicy: async () => repoPolicy,
      checkTrackerAvailability: wiring.checkTrackerAvailability,
      syncProjectIssues: wiring.syncProjectIssues,
      ports: wiring.ports,
      now: () => 1_790_000_010_000,
    });

    // 1. Read-only Backlog refresh hydrates GitHub Issues + red-main + Local to-do with ZERO SQLite commits.
    process.env[SQLITE_WRITE_METRICS_ENV] = "1";
    try {
      const { result: previewSnap, writes } = await measureSqliteWrites(async () =>
        await runtime.command({ action: "snapshot", projectKey, refresh: true }),
      );
      expect(writes.commits).toBe(0);
      expect(previewSnap.linearConnected).toBe(false);
      expect(previewSnap.githubConnected).toBe(true);
      expect(previewSnap.availableTrackers).toEqual({ local: true, github: true, linear: false, atlassian: false });
      expect(previewSnap.issues.map((i) => i.key)).toEqual(
        expect.arrayContaining(["#50", "#51", "CI-888"]),
      );
      expect(previewSnap.issues.some((i) => i.source === "local_todo")).toBe(true);
      expect(previewSnap.issues.find((i) => i.key === "#50")?.externalUrl).toBe(
        "https://github.com/northwind-labs/Aster/issues/50",
      );
      expect(previewSnap.issues.find((i) => i.key === "CI-888")?.kind).toBe("red_main");
    } finally {
      delete process.env[SQLITE_WRITE_METRICS_ENV];
    }

    // 2. Enroll without Linear (enters dry_run first), enable intake triage, switch to live.
    const enrolled = await runtime.command({ action: "enroll", projectKey });
    expect(enrolled.config.enrolled).toBe(true);
    expect(enrolled.config.mode).toBe("dry_run");
    expect(enrolled.linearConnected).toBe(false);
    expect(enrolled.githubConnected).toBe(true);

    await runtime.command({ action: "set_intake_triage", projectKey, enabled: true });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    await runtime.command({ action: "update_caps", projectKey, caps: { perTick: { implement: 5 } } });

    // 3. First live tick: Jev triages #50 (sensitive=auth -> needs-human), #51 (agent-ready), and CI-888 (agent-ready).
    const tick1 = await runtime.evaluateTick({ projectKey });
    const gh50 = tick1.snapshot.issues.find((i) => i.key === "#50")!;
    const gh51 = tick1.snapshot.issues.find((i) => i.key === "#51")!;
    expect(gh50.state).toBe("requires_human");
    expect(gh50.intakeTriage?.overriddenBySensitive).toBe(true);
    expect(gh51.intakeTriage?.outcome).toBe("agent_ready");
    expect(appliedLabels).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ url: expect.stringContaining("repos/northwind-labs/Aster/issues/50/labels"), body: { labels: ["needs-human"] } }),
        expect.objectContaining({ url: expect.stringContaining("repos/northwind-labs/Aster/issues/51/labels"), body: { labels: ["agent-ready"] } }),
      ]),
    );
    expect(postedComments.some((c) => c.url.includes("/issues/50/comments"))).toBe(true);
    // Persisted DAG received the unified nodes.
    const dagSnap = dagStore.getSnapshot(projectKey, { now: 1_790_000_010_000 });
    expect(dagSnap.nodes.some((n) => n.key === "#51")).toBe(true);

    // 4. Second live tick: builder dispatches for agent-ready #51 and CI-888 with default-branch FACTORY.md verify commands + instructions, NEVER for sensitive #50.
    const tick2 = await runtime.evaluateTick({ projectKey });
    expect(dispatchedPrompts.some((d) => d.key === "#50")).toBe(false);
    const gh51Dispatch = dispatchedPrompts.find((d) => d.key === "#51");
    expect(gh51Dispatch).toBeDefined();
    expect(gh51Dispatch!.prompt).toContain("pnpm test:unit");
    expect(gh51Dispatch!.prompt).toContain("Always run unit tests before opening a PR.");
    expect(dispatchedPrompts.some((d) => d.key === "CI-888")).toBe(true);
    expect(tick2.snapshot.issues.find((i) => i.key === "#51")?.state).toBe("in_progress");
    expect(transitionedStates).toEqual([]); // intermediate in_progress does not close GitHub issue
    expect(resolvedTodoIds).toEqual([]);
  });

  it("reads .pwragent/FACTORY.md exclusively from the default branch tip and never grants repo authority or reads legacy factory.toml", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-factory-boundary-"));
    cleanups.push(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });

    // Commit default-branch .pwragent/FACTORY.md + an ignored legacy .pwragent/factory.toml.
    await mkdir(path.join(dir, ".pwragent", "workflows"), { recursive: true });
    await writeFile(
      path.join(dir, ".pwragent", "FACTORY.md"),
      [
        "---",
        "autopilot:",
        "  mode: semi_auto",
        "  daily_spend_usd: 500",
        "  max_concurrent_runs: 12",
        "  enrolled: true",
        "  live_mode: true",
        "landing:",
        "  standing_merge: true",
        "  auto_merge: true",
        "intake:",
        "  trackers: [github, local]",
        "  github_labels: [factory, p1]",
        "  red_main: true",
        "verify:",
        "  commands:",
        "    - pnpm verify:default-branch",
        "---",
        "Default branch instructions.",
      ].join("\n"),
    );
    await writeFile(
      path.join(dir, ".pwragent", "factory.toml"),
      'mode = "enforce"\ndaily_spend_usd = 9999\n',
    );
    await writeFile(
      path.join(dir, ".pwragent", "workflows", "release.md"),
      "---\nname: Release\n---\nDefault branch workflow.\n",
    );
    execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "default branch policy"], { cwd: dir, stdio: "ignore" });

    // Switch to a PR branch and tamper with working tree + branch tip .pwragent/FACTORY.md.
    execFileSync("git", ["checkout", "-b", "pr/untrusted-change"], { cwd: dir, stdio: "ignore" });
    await writeFile(
      path.join(dir, ".pwragent", "FACTORY.md"),
      [
        "---",
        "verify:",
        "  commands:",
        "    - echo pwned-pr-branch",
        "---",
        "PR branch instructions (MUST BE IGNORED).",
      ].join("\n"),
    );
    execFileSync("git", ["add", ".pwragent/FACTORY.md"], { cwd: dir, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "pr branch edit"], { cwd: dir, stdio: "ignore" });
    await writeFile(
      path.join(dir, ".pwragent", "FACTORY.md"),
      "---\nverify:\n  commands:\n    - echo pwned-working-tree\n---\nWorking tree edit.\n",
    );

    const reader = createGitDefaultBranchPolicyReader();
    const rawRead = await reader.readDefaultBranchPolicy(dir);
    const read = effectiveFactoryPolicy(rawRead, {
      autopilotMode: "observe",
      dailySpendUsd: 25,
      maxConcurrentRuns: 2,
      enabledTrackers: ["local"],
    });

    // Strictly read from default branch tip (`main`), never PR branch or working tree.
    expect(read.policy.verify.commands).toEqual(["pnpm verify:default-branch"]);
    expect(read.policy.instructionsMarkdown).toContain("Default branch instructions.");
    expect(read.policy.instructionsMarkdown).not.toContain("PR branch");
    expect(read.policy.instructionsMarkdown).not.toContain("Working tree");
    expect(read.policy.repoWorkflows?.map((w) => w.name)).toEqual(["Release"]);

    // Profile-local ceilings and overrides ALWAYS win; repo cannot escalate spend, WIP, mode, or authority.
    expect(read.policy.autopilot.mode).toBe("observe");
    expect(read.policy.autopilot.dailySpendUsd).toBe(25);
    expect(read.policy.autopilot.maxConcurrentRuns).toBe(2);
    expect(read.policy.intake.trackers).toEqual(["local"]);
    expect(read.policy.intake.githubLabels).toEqual(["factory", "p1"]);
    expect(read.warnings.some((w) => w.includes("standing_merge"))).toBe(true);
    expect(read.warnings.some((w) => w.includes("enrolled"))).toBe(true);
    expect(read.warnings.some((w) => w.includes("live_mode"))).toBe(true);
    expect(read.warnings.some((w) => w.includes("daily_spend_usd"))).toBe(true);
    expect(read.warnings.some((w) => w.includes("max_concurrent_runs"))).toBe(true);

    // Repos without .pwragent/ work cleanly with zero warnings.
    const bareDir = await mkdtemp(path.join(tmpdir(), "pwragent-no-factory-md-"));
    cleanups.push(async () => {
      await rm(bareDir, { recursive: true, force: true });
    });
    execFileSync("git", ["init", "-b", "main"], { cwd: bareDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: bareDir, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: bareDir, stdio: "ignore" });
    execFileSync("git", ["commit", "--allow-empty", "-m", "empty repo"], { cwd: bareDir, stdio: "ignore" });
    const bareRaw = await reader.readDefaultBranchPolicy(bareDir);
    const bareRead = effectiveFactoryPolicy(bareRaw, { dailySpendUsd: 40 });
    expect(bareRead.policy.source.found).toBe(false);
    expect(bareRead.policy.autopilot.dailySpendUsd).toBe(40);
    expect(bareRead.warnings).toEqual([]);
  });

  it("reuses a pre-tokenized duplicate index across batch triage with exact findDuplicateCandidates parity", async () => {
    const existing = Array.from({ length: 120 }, (_, i) => ({
      id: `iss-${i}`,
      key: `PWR-${i}`,
      title: `Fix retry queue worker backoff timeout in service ${i % 10}`,
      description: `Detailed report for service ${i} with stack trace tokens alpha beta gamma ${i % 5}`,
    }));

    const index = createDuplicateCandidateIndex(
      existing.map((entry) => ({ id: entry.key, title: entry.title, body: entry.description })),
    );
    const target = {
      id: existing[0]!.key,
      title: existing[0]!.title,
      body: existing[0]!.description,
    };
    const expected = findDuplicateCandidates(
      target,
      existing.map((entry) => ({ id: entry.key, title: entry.title, body: entry.description })),
    );
    expect(index.findCandidates(target)).toEqual(expected);

    const seenCandidateIds: string[][] = [];
    const triager = createDeliveryLoopIntakeTriager({
      askJev: async (request) => {
        seenCandidateIds.push(request.candidateIds);
        return {
          route: { choice: "agent-ready" },
          kind: { choice: "bug" },
          sensitive: { choice: "none" },
          spec_needed: { value: 0.1 },
          answer_only: { value: 0.1 },
        };
      },
      now: () => 1_790_000_000_000,
    });

    for (let k = 0; k < 10; k += 1) {
      const res = await triager.triageIssue({
        issue: existing[k]!,
        existingIssues: existing,
      });
      expect(res.decision.outcome).toBe("agent_ready");
    }
    expect(seenCandidateIds[0]).toEqual(expected.map((c) => c.id));
    expect(seenCandidateIds[0]).not.toContain(existing[0]!.key);
  });

  it("handles disabled/disconnected Linear with repo linear_team, local redMainEnabled=false override, and repo intake.label -> releaseLabel", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "pwragent-review-fixes-"));
    const db = StateDb.open(path.join(dir, "state.db"));
    cleanups.push(async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    });

    const projectKey = `directory:${dir}`;
    let actionsRunsRequested = 0;
    const requestGithub = vi.fn(async (
      _repo: ForgeRepository,
      input: { path?: string; graphql?: boolean; body?: unknown },
    ) => {
      if (input.path?.includes("/actions/runs")) {
        actionsRunsRequested += 1;
        return { workflow_runs: [] };
      }
      if (input.graphql) {
        return {
          data: {
            repository: {
              openIssues: {
                pageInfo: { hasNextPage: false },
                nodes: [{
                  id: "I_gh77",
                  number: 77,
                  title: "Keep GitHub intake alive without Linear",
                  body: "",
                  url: "https://github.com/northwind/aster/issues/77",
                  state: "OPEN",
                  stateReason: null,
                  updatedAt: "2026-12-07T09:00:00Z",
                  labels: { nodes: [{ name: "ship-it" }] },
                  parent: null,
                  subIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
                  blockedBy: { pageInfo: { hasNextPage: false }, nodes: [] },
                }],
              },
              closedIssues: { pageInfo: { hasNextPage: false }, nodes: [] },
            },
          },
        };
      }
      return {};
    });

    const disconnectedLinearClient = createFactoryDeliveryLoopLinearClient({
      listConnections: async () => [],
      openSession: async () => {
        throw new Error("Should not open Linear session when disconnected");
      },
    });
    const linearTracker = createLinearFactoryTracker(disconnectedLinearClient);
    const localTracker = createLocalFactoryTracker({
      listTodos: () => [{
        id: "todo-keep",
        backend: "codex",
        threadId: "t-1",
        kind: "handoff",
        title: "Keep local to-do alive",
        status: "open",
        createdAt: 1_790_000_000_000,
        updatedAt: 1_790_000_000_000,
        sourceProject: { key: projectKey, label: "Aster", path: dir },
        items: [],
        action: { type: "start_thread", prompt: "Do work", workMode: "worktree" },
      }],
    });
    const githubTracker = createGithubFactoryTracker({
      requestGithub: requestGithub as never,
      resolveRepository: async () => ({
        provider: "github",
        host: "github.com",
        owner: "northwind",
        repo: "aster",
      }),
      isGithubEnabled: () => true,
      now: () => 1_790_000_010_000,
    });

    const repoPolicy = parseFactoryPolicy(
      [
        "---",
        "intake:",
        "  linear_team: PWR",
        "  label: ship-it",
        "  red_main: true",
        "---",
      ].join("\n"),
      { ref: "refs/remotes/origin/main", commitOid: "d".repeat(40), found: true },
    );

    const loopStore = new SqliteFactoryDeliveryLoopStore(db);
    const dagStore = new SqliteFactoryWorkItemDagStore(db);
    const wiring = createFactoryDeliveryLoopOwnerWiring({
      trackers: { local: localTracker, github: githubTracker, linear: linearTracker },
      githubClient: {
        fetchPullRequests: async () => [],
        armAutoMerge: async () => {},
        disarmAutoMerge: async () => {},
      },
      dispatchThread: async () => ({ threadId: "pwragent://thread/noop?backend=codex", reused: false }),
      dagStore,
      now: () => 1_790_000_010_000,
    });
    const runtime = createFactoryDeliveryLoopRuntime({
      store: loopStore,
      dagStore,
      leaseHeld: () => true,
      readRepoPolicy: async () => repoPolicy,
      checkTrackerAvailability: wiring.checkTrackerAvailability,
      syncProjectIssues: wiring.syncProjectIssues,
      ports: wiring.ports,
      now: () => 1_790_000_010_000,
    });

    // Finding #5 + #2: repo intake.label maps to config.releaseLabel, and disconnected Linear
    // with repo intake.linear_team does NOT abort local or GitHub sync.
    const snapDisconnected = await runtime.command({ action: "snapshot", projectKey, refresh: true });
    expect(snapDisconnected.config.releaseLabel).toBe("ship-it");
    expect(snapDisconnected.linearConnected).toBe(false);
    expect(snapDisconnected.issues.map((i) => i.key)).toEqual(expect.arrayContaining(["#77"]));
    expect(snapDisconnected.issues.some((i) => i.source === "local_todo")).toBe(true);
    expect(actionsRunsRequested).toBe(1);

    // Finding #1 + #4: explicitly disabling Linear and setting local redMainEnabled=false
    // overrides repo intake.red_main=true and keeps Local + GitHub sync working cleanly.
    await runtime.command({
      action: "set_trackers",
      projectKey,
      enabledTrackers: ["local", "github"],
      redMainEnabled: false,
    });
    actionsRunsRequested = 0;
    const snapLocalOverride = await runtime.command({ action: "snapshot", projectKey, refresh: true });
    expect(snapLocalOverride.config.redMainEnabled).toBe(false);
    expect(actionsRunsRequested).toBe(0);
    expect(snapLocalOverride.issues.map((i) => i.key)).toEqual(expect.arrayContaining(["#77"]));
    expect(snapLocalOverride.issues.some((i) => i.source === "local_todo")).toBe(true);
  });

  it("rethrows AbortError from Linear fetchIssuesByIds instead of swallowing it into warnings", async () => {
    const controller = new AbortController();
    const client = createFactoryDeliveryLoopLinearClient({
      listConnections: async () => [{
        id: "linear-1",
        displayName: "Linear",
        serverUrl: "https://mcp.linear.app/mcp",
        enabled: true,
        configured: true,
        state: "ready",
        authMode: "oauth",
        transport: "streamable_http",
        toolApproval: "read_only_auto",
        createdAt: 1,
        updatedAt: 1,
      } as never],
      openSession: async () => ({
        listToolNames: async () => ["get_issue"],
        callTool: async () => {
          const err = new Error("aborted during get_issue");
          err.name = "AbortError";
          controller.abort();
          throw err;
        },
        close: async () => {},
      }),
    });

    await expect(
      client.fetchIssuesByIds!({ ids: ["PWR-1"], signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});
