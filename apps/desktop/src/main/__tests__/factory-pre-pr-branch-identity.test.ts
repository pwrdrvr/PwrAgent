import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import type { NavigationThreadSummary } from "@pwragent/shared/contracts/navigation";
import {
  BUILTIN_PR_LATE_WORKFLOW_ID,
  resolveEffectiveProjectWorkflow,
  type FactoryLocalItem,
  type FactoryWorkflowRun,
} from "@pwragent/shared/factory-workflow";
import * as backendRegistry from "../app-server/backend-registry";
import {
  appServerService,
  disposeDesktopAppServerService,
  resetAppServerServiceForTests,
} from "../app-server/desktop-app-server-service";
import * as threadGit from "../app-server/thread-git-actions";
import { createFactoryAgentToolsHandler } from "../factory/factory-agent-tools-service";
import { discoverFactoryLaunchThreads } from "../factory/factory-launch-checkout";
import { FACTORY_UX_MISSING_DESIGN } from "../factory/factory-launch-ux";
import {
  collectFactoryLocalItems,
  projectFactoryRepoThreads,
  resolveFactoryLaunchPlan,
  resolveFactoryOwnershipCheckoutBranches,
  type FactoryLocalItemsPorts,
  type FactoryOwnershipThreadSummary,
} from "../factory/factory-local-threads";
import { guardFactoryLaunchCreatePullRequest } from "../factory-launch-ingress";
import type { OperatorPublication } from "../factory-operator-publication";
import * as profile from "../profile";
import * as leases from "../runtime-lease-manager";
import * as settings from "../settings/desktop-settings-singleton";
import * as admissionStorage from "../storage/factory-admission-storage";
import * as runtimeStorage from "../storage/desktop-runtime-storage";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { runIsolatedGitSync } from "./helpers/isolated-git";

const BRANCH = "feat/iphone-direct-tailnet-and-serve-fixes";
const THREAD_ID = "e78fa37c-2078-416d-8a89-f9bf2d7f1d00";
const REPO_SLUG = "example/project";
const REPOSITORY = { provider: "github", host: "github.com", owner: "example", repo: "project" } as const;

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return runIsolatedGitSync(cwd, [
    "-c", "user.name=Test",
    "-c", "user.email=test@example.org",
    "-c", "commit.gpgsign=false",
    ...args,
  ]).trim();
}

function createSyntheticWorktreeRepo(root: string, options?: { ahead?: number; behind?: number; remoteUrl?: string }) {
  const repo = path.join(root, "repo");
  const worktree = path.join(root, "worktree");
  git(root, "init", "-b", "main", repo);
  git(repo, "remote", "add", "origin", options?.remoteUrl ?? `https://github.com/${REPO_SLUG}.git`);
  writeFileSync(path.join(repo, "base.txt"), "root\n");
  git(repo, "add", "base.txt");
  git(repo, "commit", "-m", "chore: root");

  // Create attached feature worktree at the fork point, then advance feature by `ahead` and main by `behind`.
  git(repo, "worktree", "add", "-b", BRANCH, worktree);
  const ahead = options?.ahead ?? 7;
  writeFileSync(path.join(worktree, "feature.txt"), "feature 1\n");
  git(worktree, "add", "feature.txt");
  git(worktree, "commit", "-m", "feat: change 1");
  for (let i = 2; i <= ahead; i += 1) {
    git(worktree, "commit", "--allow-empty", "-m", `feat: change ${i}`);
  }
  const behind = options?.behind ?? 9;
  for (let i = 1; i <= behind; i += 1) {
    git(repo, "commit", "--allow-empty", "-m", `chore: main ${i}`);
  }
  const baseOid = git(repo, "rev-parse", "HEAD");
  git(repo, "update-ref", "refs/remotes/origin/main", baseOid);
  const headOid = git(worktree, "rev-parse", "HEAD");
  return { repo, worktree, baseOid, headOid };
}

interface OwnerHarnessOptions {
  summaryMode: "absent" | "stale" | "overlay_only";
  ahead?: number;
  behind?: number;
  staleWorkingState?: "none" | "clean_zero_ahead" | "dirty";
  storeMissingUxFailure?: boolean;
  extraThreads?: Array<{
    id: string;
    source: "codex" | "acp:antigravity";
    worktree: string;
    branch?: string;
    active?: boolean;
  }>;
}

function setupRealOwnerHarness(options: OwnerHarnessOptions) {
  resetAppServerServiceForTests();
  const root = makeTempDir("factory-pre-pr-owner-");
  const { repo, worktree, baseOid, headOid } = createSyntheticWorktreeRepo(root, {
    ahead: options.ahead,
    behind: options.behind,
  });
  const projectKey = `directory:${repo}`;
  const fixture = automaticFixture("ask", projectKey);
  const backend = "acp:antigravity" as const;
  const threadRef = buildThreadUrl({ backend, threadId: THREAD_ID });
  fixture.setup.eligibleThreadRefs = [threadRef];

  const state = {
    activeTurnId: undefined as string | undefined,
    openReview: false,
    leaseHeld: true,
    forgeEnabled: true,
    forgeAccess: "ask" as "allow" | "auto" | "ask" | "off",
    workspaceCwd: worktree,
    paused: false,
    pulls: [] as unknown[],
    remoteHead: headOid,
    createdPrs: [] as Array<{ head: string; base: string; title: string }>,
    attachedUrls: [] as string[],
  };

  const config = {
    tracking: { [projectKey]: true },
    projectPolicies: { [projectKey]: { autopilotMode: "semi_auto" as const } },
    workflowLibrary: fixture.library,
  };

  const primaryDirectory = {
    id: repo,
    kind: "worktree" as const,
    label: "project",
    path: repo,
    worktreePath: worktree,
    ...(options.summaryMode === "stale" ? { gitBranch: "HEAD" } : {}),
  };

  const overlayExtraDirs = options.summaryMode === "overlay_only"
    ? [{
        id: `pwragent-handoff:${worktree}`,
        kind: "worktree" as const,
        label: "project",
        path: repo,
        worktreePath: worktree,
      }]
    : [];

  const mainThread: NavigationThreadSummary = {
    id: THREAD_ID,
    source: backend,
    title: "iPhone direct tailnet and serve fixes",
    titleSource: "explicit",
    projectKey: options.summaryMode === "overlay_only" ? repo : worktree,
    updatedAt: 1_790_000_000_000,
    threadStatus: "idle",
    inbox: { inInbox: false },
    linkedDirectories: options.summaryMode === "overlay_only" ? [] : [primaryDirectory],
    ...(options.summaryMode === "stale"
      ? { observedGitBranch: "old-stale-branch", gitBranch: "HEAD" }
      : {}),
  };

  const extraNavThreads: NavigationThreadSummary[] = (options.extraThreads ?? []).map((entry) => ({
    id: entry.id,
    source: entry.source,
    title: `Sibling ${entry.id}`,
    titleSource: "explicit",
    projectKey: entry.worktree,
    updatedAt: 1_790_000_000_000,
    threadStatus: entry.active ? "active" : "idle",
    inbox: { inInbox: false },
    linkedDirectories: [{
      id: repo,
      kind: "worktree",
      label: "project",
      path: repo,
      worktreePath: entry.worktree,
      ...(entry.branch ? { gitBranch: entry.branch } : {}),
    }],
  }));

  const workingStateCache = new Map<string, { gitWorkingState: NonNullable<NavigationThreadSummary["gitWorkingState"]> }>();
  if (options.staleWorkingState === "clean_zero_ahead") {
    workingStateCache.set(worktree, {
      gitWorkingState: {
        dirtyFiles: 0,
        dirtyAdditions: 0,
        dirtyDeletions: 0,
        untrackedFiles: 0,
        unpushedCommits: 0,
        baseBranch: "main",
        baseTipCommit: baseOid,
        baseAheadCommitCount: 0,
        baseBehindCommitCount: 0,
        isBehindBase: false,
      },
    });
  } else if (options.staleWorkingState === "dirty") {
    workingStateCache.set(worktree, {
      gitWorkingState: {
        dirtyFiles: 4,
        dirtyAdditions: 20,
        dirtyDeletions: 5,
        untrackedFiles: 2,
        unpushedCommits: 0,
        baseBranch: "main",
        baseTipCommit: baseOid,
        baseAheadCommitCount: 0,
        baseBehindCommitCount: 0,
        isBehindBase: false,
      },
    });
  }

  const allThreads = [mainThread, ...extraNavThreads];
  const workflow = resolveEffectiveProjectWorkflow(projectKey, fixture.library);
  const realPlan = resolveFactoryLaunchPlan(projectKey, worktree, BRANCH, "main", fixture.library, workflow);
  if (options.storeMissingUxFailure) {
    const failedRun: FactoryWorkflowRun = {
      backend,
      threadId: THREAD_ID,
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
      done: [],
      resumedGates: [],
      failed: {
        stepId: "investigate",
        headOid,
        baseOid,
        policyKey: realPlan.policyKey,
        reason: FACTORY_UX_MISSING_DESIGN,
        at: 1_790_000_000_000,
      },
      updatedAt: 1_790_000_000_000,
    };
    fixture.ports.store.compareAndSet(undefined, failedRun);
  }

  const overlays: Record<string, Record<string, unknown>> = {
    [backend]: {
      [THREAD_ID]: {
        extraLinkedDirectories: overlayExtraDirs,
        prs: [],
        ...(options.summaryMode === "stale" ? { gitBranch: "HEAD", observedGitBranch: "old-stale-branch" } : {}),
      },
    },
  };

  const registryMock = {
    listThreads: async () => allThreads,
    getCachedNavigationThread: ({ backend: b, threadId: id }: { backend: string; threadId: string }) =>
      allThreads.find((t) => t.source === b && t.id === id),
    getThreadGitWorkingStateCache: () => workingStateCache,
    isRestartGateClosed: () => false,
    getStartupProviderRefreshStatus: () => ({ state: "ready" }),
    getActiveTurnForThread: ({ backend: b, threadId: id }: { backend: string; threadId: string }) => {
      if (b === backend && id === THREAD_ID && state.activeTurnId) return { turnId: state.activeTurnId };
      const sibling = options.extraThreads?.find((entry) => entry.source === b && entry.id === id);
      return sibling?.active ? { turnId: "sibling-turn" } : undefined;
    },
    reviewsInProgress: () => [],
    stackThreadActive: () => false,
    threadSettleBusy: () => false,
    resolvePausedThreadProject: () => undefined,
    resolveThreadWorkspaceCwd: async (b: string, id: string) => {
      if (b === backend && id === THREAD_ID) return state.workspaceCwd;
      return options.extraThreads?.find((entry) => entry.source === b && entry.id === id)?.worktree;
    },
    isThreadLocked: async () => false,
    resolveOperatorPullRequestAccess: async () => state.forgeAccess,
    prepareOperatorPullRequestPolicy: async () => () => {},
    attachThreadPullRequest: async ({ url }: { url: string }) => {
      state.attachedUrls.push(url);
      return { ok: true };
    },
    getLocalFilePrivateStorageRoots: () => [],
  };

  vi.spyOn(profile, "resolveActiveProfileDir").mockReturnValue(root);
  vi.spyOn(backendRegistry, "getDesktopBackendRegistry").mockReturnValue(registryMock as never);
  vi.spyOn(leases, "getExistingRuntimeLeaseManager").mockReturnValue({
    snapshot: () => ({ leaseHeld: state.leaseHeld }),
  } as never);
  vi.spyOn(settings, "getExistingDesktopConfigStore").mockReturnValue({
    read: () => config,
  } as never);
  vi.spyOn(settings, "getDesktopSettingsService").mockReturnValue({
    isForgeEnabled: () => state.forgeEnabled,
    resolveDefaultMergeMethod: () => "squash",
  } as never);
  vi.spyOn(admissionStorage, "createFactoryWorkflowRunStorage").mockReturnValue(fixture.ports.store as never);
  vi.spyOn(runtimeStorage, "createThreadReviewStorage").mockReturnValue({
    iterate: ({ backend: b, threadId: id }: { backend: string; threadId: string }) =>
      state.openReview && b === backend && id === THREAD_ID
        ? [{ id: "rev-1", status: "open", updatedAt: 10, items: [{ id: "f-1", title: "Fix issue", status: "open" }] }]
        : [],
  } as never);

  const realGit = threadGit.defaultThreadGitRunner;
  vi.spyOn(threadGit, "defaultThreadGitRunner").mockImplementation(async (cwd, args, opts) => {
    if (args[0] === "ls-remote") {
      return `${state.remoteHead}\trefs/heads/${BRANCH}\n${baseOid}\trefs/heads/main`;
    }
    if (args.includes("--format=%G?")) {
      return "G";
    }
    return realGit(cwd, args, opts);
  });

  const host = appServerService as unknown as {
    ownerNavigationActive: boolean;
    loadPrStatusRegistry: () => Promise<void>;
    getOverlayStore: () => unknown;
    resolveFactoryProject: (key: string) => Promise<unknown>;
    resolveCanonicalRepositoryKeyForProject: (key: string) => Promise<string | undefined>;
    readEffectiveFactoryProjectPolicies: () => Promise<Map<string, unknown>>;
    readFactoryFederatedThreads: () => Promise<NavigationThreadSummary[]>;
    factoryLaunchPublicationPorts: () => { requestGithub: (...args: unknown[]) => Promise<unknown> };
    forgePrToolService: (context?: unknown, prepare?: Parameters<OperatorPublication["execute"]>[0]) => unknown;
    readLocalOnlyFactoryItems: (keys: string[], opts?: { launch?: boolean }) => Promise<FactoryLocalItem[]>;
  };

  host.ownerNavigationActive = true;
  host.loadPrStatusRegistry = async () => {};
  host.getOverlayStore = () => ({
    getThreadOverlayStates: async ({ backend: b, threadIds }: { backend: string; threadIds: string[] }) => {
      const bucket = overlays[b] ?? {};
      return Object.fromEntries(threadIds.filter((id) => id in bucket).map((id) => [id, bucket[id]]));
    },
    getThreadOverlayState: async ({ backend: b, threadId: id }: { backend: string; threadId: string }) =>
      overlays[b]?.[id] ?? { extraLinkedDirectories: [], prs: [] },
  });
  host.resolveFactoryProject = async (key: string) =>
    key === projectKey
      ? { path: repo, origin: { host: "github.com", owner: "example", repo: "project", remoteName: "origin" } }
      : undefined;
  host.resolveCanonicalRepositoryKeyForProject = async (key: string) =>
    key === projectKey ? `github.com/${REPO_SLUG}` : undefined;
  host.readEffectiveFactoryProjectPolicies = async () =>
    new Map([[projectKey, {
      workflow,
      source: { ref: "refs/remotes/origin/main", commitOid: baseOid },
      autopilot: { mode: "semi_auto" },
    }]]);
  host.readFactoryFederatedThreads = async () => [];
  host.factoryLaunchPublicationPorts = () => ({
    requestGithub: async () => state.pulls,
  });
  host.forgePrToolService = (_context?: unknown, prepare?: Parameters<OperatorPublication["execute"]>[0]) => ({
    resolveRepository: (args: { repository?: typeof REPOSITORY }) => args.repository ?? REPOSITORY,
    prepare: async (_op: string, args: Record<string, unknown>) => ({ repository: REPOSITORY, args }),
    execute: async (_op: string, args: { head?: string; base?: string; title?: string }) => {
      const head = args.head ?? BRANCH;
      const base = args.base ?? "main";
      const check = await prepare!(REPOSITORY, head);
      check();
      const prNumber = 6100 + state.createdPrs.length;
      state.createdPrs.push({ head, base, title: args.title ?? "" });
      return {
        pullRequest: {
          number: prNumber,
          title: args.title ?? "PR",
          url: `https://github.com/${REPO_SLUG}/pull/${prNumber}`,
          state: "open",
          draft: false,
          head: { ref: head, sha: headOid, repository: REPO_SLUG },
          base: { ref: base, sha: baseOid },
        },
      };
    },
  });

  appServerService.installFactoryLaunchOwner({
    ...fixture.ports.owner,
    readSetup: async () => structuredClone({
      ...fixture.setup,
      automation: { ...fixture.setup.automation, paused: state.paused },
    }),
  });

  return {
    root,
    repo,
    worktree,
    baseOid,
    headOid,
    projectKey,
    backend,
    threadRef,
    fixture,
    state,
    host,
    workflow,
    realPlan,
    readBoard: () => host.readLocalOnlyFactoryItems([projectKey]),
    readLaunch: () => host.readLocalOnlyFactoryItems([projectKey], { launch: true }),
  };
}

afterEach(() => {
  appServerService?.preparePrPollingShutdown();
  vi.restoreAllMocks();
  disposeDesktopAppServerService();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("pre-PR local branch and checkout identity across board, handback preview, and owner creation", () => {
  it.each(["absent", "stale", "overlay_only"] as const)(
    "resolves real local branch and surfaces stored Investigate UX failure when ACP summary fields are %s",
    async (summaryMode) => {
      const h = setupRealOwnerHarness({
        summaryMode,
        staleWorkingState: "clean_zero_ahead",
        storeMissingUxFailure: true,
      });

      // 1. Factory board (readLocalOnlyFactoryItems without launch) resolves real branch, head, and ahead/behind counts.
      const items = await h.readBoard();
      expect(items).toHaveLength(1);
      const item = items[0]!;
      expect(item.branch).toBe(BRANCH);
      expect(item.detached).toBe(false);
      expect(item.headOid).toBe(h.headOid);
      expect(item.worktreePath).toBe(h.worktree);
      expect(item.git).toMatchObject({
        dirtyFiles: 0,
        untrackedFiles: 0,
        baseTipCommit: h.baseOid,
        baseAheadCommitCount: 7,
        baseBehindCommitCount: 9,
      });
      expect(item.plan.find((entry) => entry.step.id === "commit")?.status).toBe("done");
      expect(item.disposition.nextStep?.step.id).toBe("investigate");
      expect(item.disposition.reasonLine).toBe(FACTORY_UX_MISSING_DESIGN);

      // 2. read_factory_state reports real branch, headSha, and stored Investigate UX failure (not Commit blocked).
      const tools = createFactoryAgentToolsHandler({
        listProjects: async () => [{ key: h.projectKey, label: "project", path: h.repo, tracked: true }],
        readProject: async () => ({
          projectKey: h.projectKey,
          projectLabel: "project",
          repository: REPO_SLUG,
          pullRequests: [],
          truncated: false,
          generatedAt: 100,
        } as never),
        readFocus: () => undefined,
        sendUiCommand: async () => undefined,
        readPolicy: async () => ({
          source: { ref: "main", commitOid: h.baseOid, path: ".pwragent/FACTORY.md", found: false },
          autopilot: { mode: "semi_auto" },
          triage: { enabled: false },
          intake: {},
          verify: { commands: [] },
          review: { required: true },
          seats: { requiredHuman: 0 },
          riskRouting: {},
        } as never),
        readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
        readLocalItems: async () => items,
      } as never);
      const stateRes = await tools({
        operation: "read_factory_state",
        args: { projectKey: h.projectKey },
        context: { now: 100, caller: { backend: h.backend, threadId: THREAD_ID, transport: "mcp" } },
      } as never);
      expect(stateRes).toMatchObject({
        ok: true,
        data: {
          lanes: {
            "Needs you": [
              expect.objectContaining({
                threadRef: h.threadRef,
                branch: BRANCH,
                headSha: h.headOid,
                reason: FACTORY_UX_MISSING_DESIGN,
                blocking: expect.objectContaining({
                  source: "failed",
                  stepId: "investigate",
                  reason: FACTORY_UX_MISSING_DESIGN,
                }),
              }),
            ],
          },
        },
      });

      // 3. Before handback, create_pull_request refuses with the real Investigate UX block (never "Refresh the owning thread...").
      h.state.activeTurnId = "turn-pr-1";
      const caller = { backend: h.backend, threadId: THREAD_ID, turnId: "turn-pr-1", transport: "mcp" as const };
      const prArgs = { repository: REPOSITORY, head: BRANCH, base: "main", title: "Direct tailnet fixes" };
      await expect(
        appServerService.prepareForgePrToolForAgent("create_pull_request", prArgs, caller),
      ).rejects.toMatchObject({
        code: "forbidden",
        message: expect.stringContaining(FACTORY_UX_MISSING_DESIGN),
      });

      // 4. Operator handback preview and confirm succeed through real appServerService.factoryPublicationHandback.
      const preview = await appServerService.factoryPublicationHandback({
        action: "preview",
        projectKey: h.projectKey,
        backend: h.backend,
        threadId: THREAD_ID,
      });
      expect(preview).toMatchObject({
        ok: true,
        action: "preview",
        preview: {
          branch: BRANCH,
          headOid: h.headOid,
          baseBranch: "main",
          baseOid: h.baseOid,
          blocking: expect.objectContaining({ stepId: "investigate", reason: FACTORY_UX_MISSING_DESIGN }),
        },
      });
      if (!preview.ok || preview.action !== "preview") throw new Error("Expected handback preview");

      const confirmed = await appServerService.factoryPublicationHandback({
        action: "confirm",
        projectKey: h.projectKey,
        backend: h.backend,
        threadId: THREAD_ID,
        digest: preview.digest,
      });
      expect(confirmed).toMatchObject({ ok: true, action: "confirm", handback: { state: "active", branch: BRANCH, headOid: h.headOid } });

      // 5. After handback confirm, owner PR creation succeeds via real prepareForgePrToolForAgent + operatorFactoryCreate + confirmFactoryLaunch.
      const prepared = await appServerService.prepareForgePrToolForAgent("create_pull_request", prArgs, caller);
      expect(prepared.factoryHandback).toBeDefined();
      expect(prepared.factoryHandback?.requireApproval).toBe(false);
      const created = await prepared.factoryHandback!.run();
      expect(created).toMatchObject({
        attachedToThread: true,
        number: 6100,
        factory: { headOid: h.headOid, status: "operator_published" },
      });
      expect(h.state.createdPrs).toEqual([{ head: BRANCH, base: "main", title: "Direct tailnet fixes" }]);
      expect(h.state.attachedUrls).toEqual([`https://github.com/${REPO_SLUG}/pull/6100`]);
    },
  );

  it("preserves real detachment and never trusts PR input or stale summary fields for branch identity", async () => {
    const h = setupRealOwnerHarness({ summaryMode: "stale", ahead: 1, behind: 1 });
    // Detach the real worktree while stale summary fields still claim a branch name.
    git(h.worktree, "switch", "--detach", h.headOid);

    const items = await h.readBoard();
    expect(items).toHaveLength(1);
    expect(items[0]?.detached).toBe(true);
    expect(items[0]?.branch).toBeUndefined();
    expect(items[0]?.headOid).toBe(h.headOid);
    expect(items[0]!.plan.find((entry) => entry.step.id === "commit")?.status).toBe("blocked");

    const preview = await appServerService.factoryPublicationHandback({
      action: "preview",
      projectKey: h.projectKey,
      backend: h.backend,
      threadId: THREAD_ID,
    });
    expect(preview).toMatchObject({ ok: false, action: "preview" });

    // Caller supplies BRANCH in PR input, which must NEVER override real detachment.
    h.state.activeTurnId = "turn-detached";
    const caller = { backend: h.backend, threadId: THREAD_ID, turnId: "turn-detached", transport: "mcp" as const };
    await expect(
      appServerService.prepareForgePrToolForAgent(
        "create_pull_request",
        { repository: REPOSITORY, head: BRANCH, base: "main", title: "Should fail" },
        caller,
      ),
    ).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringContaining("Refresh the owning thread, branch and repository"),
    });
  });

  it("rejects wrong repository / mismatched worktree checkout identity across board, handback preview, and creation", async () => {
    const h = setupRealOwnerHarness({ summaryMode: "absent", ahead: 1, behind: 1 });
    // Replace the worktree directory with a completely unrelated repository on the same branch name.
    const otherRoot = makeTempDir("factory-wrong-repo-");
    const otherRepo = path.join(otherRoot, "other");
    git(otherRoot, "init", "-b", "main", otherRepo);
    git(otherRepo, "remote", "add", "origin", "https://github.com/evil/other.git");
    writeFileSync(path.join(otherRepo, "file.txt"), "x\n");
    git(otherRepo, "add", "file.txt");
    git(otherRepo, "commit", "-m", "init");
    git(otherRepo, "switch", "-c", BRANCH);
    writeFileSync(path.join(otherRepo, "feat.txt"), "y\n");
    git(otherRepo, "add", "feat.txt");
    git(otherRepo, "commit", "-m", "feat");
    const otherBase = git(otherRepo, "rev-parse", "main");
    git(otherRepo, "update-ref", "refs/remotes/origin/main", otherBase);

    // Point the thread's linked worktreePath at the unrelated repository checkout while claiming h.repo as project.
    const threads = await backendRegistry.getDesktopBackendRegistry().listThreads({} as never);
    threads[0]!.projectKey = otherRepo;
    threads[0]!.linkedDirectories[0]!.worktreePath = otherRepo;
    h.state.workspaceCwd = otherRepo;

    const items = await h.readBoard();
    // Board must NOT report a valid attached branch/head for a worktree belonging to a different repository.
    if (items.length > 0) {
      expect(items[0]!.branch).toBeUndefined();
      expect(items[0]!.detached).toBe(true);
      expect(items[0]!.headOid).toBeUndefined();
    }

    const preview = await appServerService.factoryPublicationHandback({
      action: "preview",
      projectKey: h.projectKey,
      backend: h.backend,
      threadId: THREAD_ID,
    });
    expect(preview).toMatchObject({ ok: false, action: "preview" });

    h.state.activeTurnId = "turn-wrong-repo";
    await expect(
      appServerService.prepareForgePrToolForAgent(
        "create_pull_request",
        { repository: REPOSITORY, head: BRANCH, base: "main", title: "Wrong repo" },
        { backend: h.backend, threadId: THREAD_ID, turnId: "turn-wrong-repo", transport: "mcp" },
      ),
    ).rejects.toMatchObject({ code: "forbidden" });
  });

  it("preserves stale/wrong head, dirty worktree, scope, review, grant, and competing-thread checks", async () => {
    const h = setupRealOwnerHarness({ summaryMode: "absent", ahead: 1, behind: 1 });
    h.state.activeTurnId = "turn-checks";
    const caller = { backend: h.backend, threadId: THREAD_ID, turnId: "turn-checks", transport: "mcp" as const };
    const prArgs = { repository: REPOSITORY, head: BRANCH, base: "main", title: "Checks" };

    // 1. Wrong PR head branch name is refused.
    await expect(
      appServerService.prepareForgePrToolForAgent("create_pull_request", { ...prArgs, head: "feat/wrong-branch" }, caller),
    ).rejects.toMatchObject({ code: "forbidden" });

    // 2. Dirty worktree is detected from live Git even when cached working state is clean.
    writeFileSync(path.join(h.worktree, "uncommitted.txt"), "dirty\n");
    const dirtyItems = await h.readBoard();
    expect(dirtyItems[0]!.git.dirtyFiles).toBeGreaterThan(0);
    expect(await appServerService.factoryPublicationHandback({
      action: "preview", projectKey: h.projectKey, backend: h.backend, threadId: THREAD_ID,
    })).toMatchObject({ ok: false, action: "preview", refusal: expect.stringMatching(/unfinished edits/i) });
    await expect(
      appServerService.prepareForgePrToolForAgent("create_pull_request", prArgs, caller),
    ).rejects.toMatchObject({ code: "forbidden", message: expect.stringMatching(/Commit or preserve edits/i) });
    rmSync(path.join(h.worktree, "uncommitted.txt"));

    // 3. Open review blocks handback preview and creation.
    h.state.openReview = true;
    expect(await appServerService.factoryPublicationHandback({
      action: "preview", projectKey: h.projectKey, backend: h.backend, threadId: THREAD_ID,
    })).toMatchObject({ ok: false, action: "preview", refusal: expect.stringMatching(/review/i) });
    await expect(
      appServerService.prepareForgePrToolForAgent("create_pull_request", prArgs, caller),
    ).rejects.toMatchObject({ code: "forbidden", message: expect.stringMatching(/review/i) });
    h.state.openReview = false;

    // 4. Out-of-scope workspace (thread moved to another cwd) blocks handback preview and creation.
    h.state.workspaceCwd = path.join(h.root, "other-cwd");
    expect(await appServerService.factoryPublicationHandback({
      action: "preview", projectKey: h.projectKey, backend: h.backend, threadId: THREAD_ID,
    })).toMatchObject({ ok: false, action: "preview" });
    h.state.workspaceCwd = h.worktree;

    // 5. Paused automation / revoked grant blocks handback preview and creation.
    h.state.paused = true;
    expect(await appServerService.factoryPublicationHandback({
      action: "preview", projectKey: h.projectKey, backend: h.backend, threadId: THREAD_ID,
    })).toMatchObject({ ok: false, action: "preview", refusal: expect.stringMatching(/paused/i) });
    h.state.paused = false;

    // 6. Confirm handback at current head, then advance HEAD -> handback is invalidated on stale head!
    const preview = await appServerService.factoryPublicationHandback({
      action: "preview", projectKey: h.projectKey, backend: h.backend, threadId: THREAD_ID,
    });
    if (!preview.ok || preview.action !== "preview") throw new Error("Expected preview");
    const confirmed = await appServerService.factoryPublicationHandback({
      action: "confirm", projectKey: h.projectKey, backend: h.backend, threadId: THREAD_ID, digest: preview.digest,
    });
    expect(confirmed).toMatchObject({ ok: true, action: "confirm" });

    writeFileSync(path.join(h.worktree, "extra.txt"), "new commit\n");
    git(h.worktree, "add", "extra.txt");
    git(h.worktree, "commit", "-m", "feat: move head");
    await expect(
      appServerService.prepareForgePrToolForAgent("create_pull_request", prArgs, caller),
    ).rejects.toMatchObject({ code: "forbidden", message: expect.stringMatching(/ended because The branch moved/i) });
  });

  it("blocks duplicate publication when a sibling local thread shares the worktree even with absent ACP summary branch", async () => {
    const h = setupRealOwnerHarness({ summaryMode: "absent", ahead: 1, behind: 1 });
    // Add a second local thread sharing the exact same worktree with absent branch metadata.
    const threads = await backendRegistry.getDesktopBackendRegistry().listThreads({} as never);
    threads.push({
      id: "sibling-thread",
      source: "acp:antigravity",
      title: "Sibling on same worktree",
      titleSource: "explicit",
      projectKey: h.worktree,
      updatedAt: 1_790_000_000_000,
      threadStatus: "idle",
      linkedDirectories: [{
        id: h.repo,
        kind: "worktree",
        label: "project",
        path: h.repo,
        worktreePath: h.worktree,
      }],
    });

    h.state.activeTurnId = "turn-dup";
    await expect(
      appServerService.prepareForgePrToolForAgent(
        "create_pull_request",
        { repository: REPOSITORY, head: BRANCH, base: "main", title: "Dup" },
        { backend: h.backend, threadId: THREAD_ID, turnId: "turn-dup", transport: "mcp" },
      ),
    ).rejects.toMatchObject({ code: "forbidden", message: expect.stringMatching(/another thread also uses it/i) });
  });

  it("deduplicates Git checkout reads across shared worktree paths and never reads local Git for remote peer threads", async () => {
    const projectKey = "directory:/src/repo";
    const sharedCwd = "/worktrees/shared";
    const gitCalls: Array<{ cwd: string; args: string[] }> = [];
    const fakeGit = vi.fn(async (cwd: string, args: string[]) => {
      gitCalls.push({ cwd, args });
      if (args.includes("status")) {
        return `# branch.oid ${"d".repeat(40)}\0# branch.head ${BRANCH}\0`;
      }
      if (args[0] === "rev-parse") return "e".repeat(40);
      if (args[0] === "rev-list") return "9\t7";
      return "";
    });

    const local1 = {
      id: "local-1",
      source: "acp:antigravity",
      title: "Local 1",
      projectKey: sharedCwd,
      updatedAt: 100,
      threadStatus: "idle",
      linkedDirectories: [{ id: "/src/repo", kind: "worktree", label: "repo", path: "/src/repo", worktreePath: sharedCwd }],
    } as unknown as NavigationThreadSummary;
    const local2 = {
      id: "local-2",
      source: "acp:antigravity",
      title: "Local 2",
      projectKey: `${sharedCwd}/`,
      updatedAt: 100,
      threadStatus: "idle",
      linkedDirectories: [{ id: "/src/repo", kind: "worktree", label: "repo", path: "/src/repo", worktreePath: `${sharedCwd}/` }],
    } as unknown as NavigationThreadSummary;
    const remotePeer = {
      id: "remote-1",
      source: "acp:antigravity",
      title: "Remote peer",
      projectKey,
      updatedAt: 100,
      threadStatus: "idle",
      linkedDirectories: [{ id: "/src/repo", kind: "worktree", label: "repo", path: "/src/repo", worktreePath: "/remote/only/path", gitBranch: "feat/remote" }],
      gitWorkingState: {
        dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1,
        baseBranch: "main", baseTipCommit: "e".repeat(40), baseAheadCommitCount: 1, baseBehindCommitCount: 0,
      },
      federation: {
        ref: { target: { scope: "remote", instanceId: "peer-m4" }, backend: "acp:antigravity", threadId: "remote-1" },
        instanceLabel: "M4 Mini",
        peerStatus: "connected",
      },
    } as unknown as NavigationThreadSummary;

    const ports: FactoryLocalItemsPorts = {
      listThreads: () => [local1, local2, remotePeer],
      hasActiveTurn: () => false,
      isLiveReviewRunning: () => false,
      iterateThreadReviews: () => [],
      readWorkflowRun: () => undefined,
      readDeliveryBaseBranch: () => "main",
      readDeliveryRemoteName: () => "origin",
      readWorkflowLibrary: () => ({ workflows: [], snippets: [], assignments: { [projectKey]: { workflowId: BUILTIN_PR_LATE_WORKFLOW_ID } } }),
      readProjectAutopilotMode: () => "semi_auto",
      projectLabel: () => "repo",
      git: fakeGit,
      now: () => 100,
    };

    const items = await collectFactoryLocalItems(ports, [projectKey]);
    expect(items).toHaveLength(3);
    expect(items.filter((i) => !i.peer).every((i) => i.branch === BRANCH && !i.detached)).toBe(true);
    expect(items.find((i) => i.peer)?.branch).toBe("feat/remote");
    // Shared local path (including trailing slash variant) read status and base exactly ONCE; remote path NEVER read.
    expect(gitCalls.filter((call) => call.args.includes("status"))).toHaveLength(1);
    expect(gitCalls.filter((call) => call.args[0] === "rev-parse")).toHaveLength(1);
    expect(gitCalls.filter((call) => call.args[0] === "rev-list")).toHaveLength(1);
    expect(gitCalls.some((call) => call.cwd.includes("/remote/"))).toBe(false);
  });

  it("matches launch discovery and board readLocalOnlyFactoryItems on a cold-cache pre-PR worktree with absent ACP branch", async () => {
    const h = setupRealOwnerHarness({
      summaryMode: "absent",
      staleWorkingState: "none",
      storeMissingUxFailure: true,
    });
    const [boardItems, launchItems] = await Promise.all([h.readBoard(), h.readLaunch()]);
    expect(boardItems).toHaveLength(1);
    expect(launchItems).toHaveLength(1);
    expect(boardItems[0]).toMatchObject({
      branch: BRANCH,
      detached: false,
      headOid: h.headOid,
      worktreePath: h.worktree,
      policyKey: launchItems[0]!.policyKey,
      git: {
        dirtyFiles: 0,
        untrackedFiles: 0,
        baseTipCommit: h.baseOid,
        baseAheadCommitCount: 7,
        baseBehindCommitCount: 9,
      },
    });
    expect(boardItems[0]!.disposition.nextStep?.step.id).toBe("investigate");
    expect(boardItems[0]!.disposition.reasonLine).toBe(FACTORY_UX_MISSING_DESIGN);
  });

  it("projects multi-repo ownership from each repository's own checkout without leaking factoryTurnCwd across repos", async () => {
    const rootA = makeTempDir("pwragent-multirepo-a-");
    const rootB = makeTempDir("pwragent-multirepo-b-");
    const repoA = createSyntheticWorktreeRepo(rootA, { ahead: 1, behind: 0, remoteUrl: "https://github.com/example/repo-a.git" });
    const repoB = createSyntheticWorktreeRepo(rootB, { ahead: 1, behind: 0, remoteUrl: "https://github.com/example/repo-b.git" });
    git(repoA.worktree, "checkout", "-b", "feat/repo-a-branch");
    git(repoB.worktree, "checkout", "-b", "feat/repo-b-branch");

    const multiRepoThread = {
      id: "multi-repo-thread",
      source: "acp:antigravity",
      title: "Multi-repo work",
      projectKey: repoA.repo,
      factoryTurnCwd: repoA.worktree,
      updatedAt: 100,
      threadStatus: "idle",
      linkedDirectories: [
        { id: "dir-a", kind: "worktree", label: "repo-a", path: repoA.repo, worktreePath: repoA.worktree, repositoryKey: "github.com/example/repo-a" },
        { id: "dir-b", kind: "worktree", label: "repo-b", path: repoB.repo, worktreePath: repoB.worktree, repositoryKey: "github.com/example/repo-b" },
      ],
    } as unknown as FactoryOwnershipThreadSummary;

    const observedBranchByPath = await resolveFactoryOwnershipCheckoutBranches([multiRepoThread]);
    const repoBThreads = projectFactoryRepoThreads({
      projectKey: `directory:${repoB.repo}`,
      repositoryKey: "github.com/example/repo-b",
      localHostLabel: "This machine",
      hasActiveTurn: () => false,
      observedBranchByPath,
      threads: [multiRepoThread],
    });
    expect(repoBThreads).toHaveLength(1);
    expect(repoBThreads[0]!.branches).toEqual(["feat/repo-b-branch"]);
    expect(repoBThreads[0]!.branches).not.toContain("feat/repo-a-branch");

    // Same-repo multi-directory thread (local primary + worktree secondary) still resolves the worktree's live branch.
    const sameRepoThread = {
      id: "same-repo-multi-dir",
      source: "acp:antigravity",
      title: "Same-repo worktree second",
      projectKey: repoB.repo,
      factoryTurnCwd: repoB.worktree,
      updatedAt: 100,
      threadStatus: "idle",
      linkedDirectories: [
        { id: "dir-b-local", kind: "local", label: "repo-b", path: repoB.repo, repositoryKey: "github.com/example/repo-b" },
        { id: "dir-b-wt", kind: "worktree", label: "repo-b", path: repoB.repo, worktreePath: repoB.worktree, repositoryKey: "github.com/example/repo-b" },
      ],
    } as unknown as FactoryOwnershipThreadSummary;
    const sameRepoObserved = await resolveFactoryOwnershipCheckoutBranches([sameRepoThread]);
    const sameRepoProjected = projectFactoryRepoThreads({
      projectKey: `directory:${repoB.repo}`,
      repositoryKey: "github.com/example/repo-b",
      localHostLabel: "This machine",
      hasActiveTurn: () => false,
      observedBranchByPath: sameRepoObserved,
      threads: [sameRepoThread],
    });
    expect(sameRepoProjected).toHaveLength(1);
    expect(sameRepoProjected[0]!.branches).toEqual(["feat/repo-b-branch"]);
  });

  it("preserves detached-HEAD drift rejection for non-handoff Codex threads while admitting non-Codex detached metadata", async () => {
    const projectKey = "directory:/work/project";
    const oid = "1".repeat(40);
    const head = "2".repeat(40);
    const fakeGit = vi.fn(async (_cwd: string, args: string[]) =>
      args.includes("rev-list") ? "0\t2" : `# branch.oid ${head}\0# branch.head feat/switched\0`);

    const nonHandoffCodexDetached = {
      id: "codex-detached",
      source: "codex",
      projectKey,
      factoryTurnCwd: "/work/linked-codex",
      gitBranch: "HEAD",
      linkedDirectories: [{
        id: "local-1",
        path: "/work/project",
        worktreePath: "/work/linked-codex",
        kind: "worktree",
        gitBranch: "HEAD",
      }],
    } as unknown as FactoryOwnershipThreadSummary;

    const acpHydratedDetachedMeta = {
      id: "acp-hydrated",
      source: "acp:antigravity",
      projectKey,
      factoryTurnCwd: "/work/linked-acp",
      gitBranch: undefined,
      linkedDirectories: [{
        id: "local-2",
        path: "/work/project",
        worktreePath: "/work/linked-acp",
        kind: "worktree",
        gitBranch: "HEAD",
      }],
    } as unknown as FactoryOwnershipThreadSummary;

    const { candidates } = await discoverFactoryLaunchThreads(
      [nonHandoffCodexDetached, acpHydratedDetachedMeta],
      new Map([[projectKey, { branch: "main", oid }]]),
      fakeGit,
    );
    expect(candidates.map((candidate) => candidate.id)).toEqual(["acp-hydrated"]);
  });

  it("keeps board, launch, and handback checkout identity aligned when a thread's worktree is linked second", async () => {
    const h = setupRealOwnerHarness({
      summaryMode: "absent",
      ahead: 2,
      behind: 1,
      storeMissingUxFailure: true,
    });
    // Replace the thread's linkedDirectories with local repo at index 0 and execution worktree at index 1.
    const threads = await backendRegistry.getDesktopBackendRegistry().listThreads({} as never);
    threads[0] = {
      ...threads[0]!,
      projectKey: h.repo,
      linkedDirectories: [
        { id: "primary-local", kind: "local", label: "project", path: h.repo },
        { id: "secondary-wt", kind: "worktree", label: "project", path: h.repo, worktreePath: h.worktree },
      ],
    };

    const [boardItems, launchItems] = await Promise.all([h.readBoard(), h.readLaunch()]);
    expect(boardItems).toHaveLength(1);
    expect(launchItems).toHaveLength(1);
    expect(boardItems[0]).toMatchObject({
      worktreePath: h.worktree,
      branch: BRANCH,
      detached: false,
      headOid: h.headOid,
    });
    expect(boardItems[0]!.worktreePath).toBe(launchItems[0]!.worktreePath);

    const preview = await appServerService.factoryPublicationHandback({
      action: "preview",
      projectKey: h.projectKey,
      backend: h.backend,
      threadId: THREAD_ID,
    });
    if (!preview.ok || preview.action !== "preview") {
      throw new Error(`Expected handback preview to succeed: ${JSON.stringify(preview)}`);
    }
    expect(preview.preview.branch).toBe(BRANCH);
    expect(preview.preview.headOid).toBe(h.headOid);

    const confirmed = await appServerService.factoryPublicationHandback({
      action: "confirm",
      projectKey: h.projectKey,
      backend: h.backend,
      threadId: THREAD_ID,
      digest: preview.digest,
    });
    if (!confirmed.ok || confirmed.action !== "confirm") {
      throw new Error(`Expected handback confirm to succeed: ${JSON.stringify(confirmed)}`);
    }
    expect(confirmed.handback.state).toBe("active");
  });

  it("does not match unrelated detached threads in launch ingress when PR head is omitted", async () => {
    const projectKey = "directory:/work/project";
    const fixture = automaticFixture("auto_ready", projectKey);
    const detachedOther: FactoryLocalItem = {
      ...fixture.item(),
      key: "thread:codex:detached-other",
      threadId: "detached-other",
      threadRef: buildThreadUrl({ backend: "codex", threadId: "detached-other" }),
      projectKey,
      ownerProjectKey: projectKey,
      branch: undefined,
      detached: true,
    };
    const config = {
      tracking: { [projectKey]: true },
      workflowLibrary: fixture.library,
    };
    const canonicalKey = async () => "github.com/example/project";
    const items = async () => [detachedOther];

    // Non-owning caller omitting `head` must NOT be blocked by an unrelated detached row.
    await expect(
      guardFactoryLaunchCreatePullRequest(
        config,
        { backend: "acp:antigravity", threadId: "unrelated-caller", repository: REPOSITORY },
        canonicalKey,
        items,
      ),
    ).resolves.toBeUndefined();

    // Enrolled caller omitting `head` must get refresh-thread/branch guidance, NOT "another thread also uses it".
    const selfEnrolled: FactoryLocalItem = {
      ...fixture.item(),
      key: "thread:acp:antigravity:self-enrolled",
      backend: "acp:antigravity",
      threadId: "self-enrolled",
      threadRef: buildThreadUrl({ backend: "acp:antigravity", threadId: "self-enrolled" }),
      projectKey,
      ownerProjectKey: projectKey,
      branch: BRANCH,
      detached: false,
    };
    await expect(
      guardFactoryLaunchCreatePullRequest(
        config,
        { backend: "acp:antigravity", threadId: "self-enrolled", repository: REPOSITORY },
        canonicalKey,
        async () => [selfEnrolled, detachedOther],
        { base: "main" },
      ),
    ).rejects.toMatchObject({
      code: "forbidden",
      message: expect.stringMatching(/Refresh the owning thread, branch and repository/i),
    });
  });

  it("skips git checkout inspection when a local worktree fails project identity verification", async () => {
    const projectRoot = makeTempDir("pwragent-id-proj-");
    const foreignRoot = makeTempDir("pwragent-id-foreign-");
    const projectRepo = createSyntheticWorktreeRepo(projectRoot, { ahead: 1, behind: 0 });
    const foreignRepo = createSyntheticWorktreeRepo(foreignRoot, { ahead: 1, behind: 0, remoteUrl: "https://github.com/other/foreign.git" });
    const projectKey = `directory:${projectRepo.repo}`;
    const readCheckoutHead = vi.fn(async () => ({ headOid: foreignRepo.headOid, branch: BRANCH, dirty: false }));

    const thread = {
      id: "foreign-wt-thread",
      source: "acp:antigravity",
      title: "Foreign worktree",
      projectKey: projectRepo.repo,
      updatedAt: 100,
      threadStatus: "idle",
      linkedDirectories: [{
        id: "foreign-wt",
        kind: "worktree",
        label: "project",
        path: projectRepo.repo,
        worktreePath: foreignRepo.worktree,
        gitBranch: "stale/should-not-leak",
      }],
    } as unknown as NavigationThreadSummary;

    const items = await collectFactoryLocalItems(
      {
        listThreads: () => [thread],
        hasActiveTurn: () => false,
        isLiveReviewRunning: () => false,
        iterateThreadReviews: () => [],
        readWorkflowRun: () => undefined,
        readDeliveryBaseBranch: () => "main",
        readDeliveryRemoteName: () => "origin",
        readWorkflowLibrary: () => ({ workflows: [], snippets: [], assignments: { [projectKey]: { workflowId: BUILTIN_PR_LATE_WORKFLOW_ID } } }),
        readProjectAutopilotMode: () => "semi_auto",
        projectLabel: () => "project",
        readCheckoutHead,
        now: () => 100,
      },
      [projectKey],
    );

    // Checkout failed verifyLocalCheckoutBelongsToProject, so no checkout read / git status runs in foreignRepo.worktree
    // and stale summary branch metadata never leaks.
    expect(readCheckoutHead).not.toHaveBeenCalled();
    expect(items).toHaveLength(1);
    expect(items[0]!.branch).toBeUndefined();
    expect(items[0]!.detached).toBe(true);
    expect(items[0]!.headOid).toBeUndefined();
  });
});
