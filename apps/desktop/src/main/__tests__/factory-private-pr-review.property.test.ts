import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import {
  evaluatePrivatePrReviewCoverage,
  evaluatePrivatePrReviewTerminal,
  factoryPrivatePrReviewId,
  validatePrivatePrReviewModelFloor,
} from "@pwragent/owner-core/factory-private-pr-review";
import { classifyReviewEvidence } from "@pwragent/owner-core/factory-review-coverage";
import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { FactoryPrivatePrReviewRecord } from "@pwragent/shared/factory-private-pr-review";
import type {
  FactoryProjectOption,
  FactoryProjectProjection,
} from "@pwragent/shared/factory-projection";
import type { StoredTurnRoutingRule } from "@pwragent/shared/turn-routing";
import { SqliteFactoryPrivatePrReviewStore } from "@pwragent/sqlite-storage/factory-private-pr-review-store";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import { runGitCommand } from "../app-server/git-executable";
import {
  createFactoryAgentToolsHandler,
  resolveFactoryPrReviewCoverage,
} from "../factory/factory-agent-tools-service";
import type { GithubPrLiveSnapshot } from "../factory/factory-autopilot-live-pr";
import {
  collectFactoryLocalPrStates,
  createBatchedPrivatePrReviewReader,
} from "../factory/factory-local-pr-state";
import {
  FactoryPrivatePrReview,
  prepareExactPrivatePrRevision,
  type PrivatePrReviewGitRunner,
} from "../factory/factory-private-pr-review";
import {
  selectPrivatePrReviewTarget,
  type PrivatePrReviewSetup,
} from "../factory/factory-private-pr-review-selection";
import {
  factoryCodingAccountRef,
  type CodingOwner,
} from "../factory/factory-selection-policy";
import { selectReviewCoverageAnchor } from "../factory/factory-review-coverage-runtime";
import { handleOutpostCommand } from "../headless/outpost";
import {
  measureSqliteWrites,
  resetSqliteWriteMetrics,
  SQLITE_WRITE_METRICS_ENV,
} from "../state/sqlite-write-metrics";
import {
  resetDesktopOverlayStoreForTests,
  setDesktopOverlayStoreForTests,
} from "../storage/desktop-overlay-store";
import { SqliteOverlayStore } from "../storage/overlay-store-sqlite";
import { SqliteThreadReviewStorage } from "../storage/thread-review-storage-sqlite";
import { getReviewAutoFixArming } from "../thread-reviews/review-auto-fix";
import { completedThreadReview } from "../thread-reviews/thread-review-events";
import { ThreadReviewService } from "../thread-reviews/thread-review-service";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { createDeferred, git, MockBackendClient } from "./helpers/backend-registry-fixture";
import { createTempStateDb, openFreshStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

afterEach(() => {
  resetDesktopOverlayStoreForTests();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const REPO = "northwind-labs/fixture";
const PR_NUMBER = 42;
const PR_URL = `https://github.com/${REPO}/pull/${PR_NUMBER}`;
const REVIEWER_THREAD_ID = "private-pr-reviewer-1";
const UNRELATED_THREAD_ID = "unrelated-impl-thread";

const CLEAR_OUTPUT = JSON.stringify({
  findings: [],
  overall_correctness: "patch is correct",
  overall_explanation: "Verified the isolated fork commit range; no regressions found.",
  overall_confidence_score: 0.94,
});

const FINDINGS_OUTPUT = JSON.stringify({
  findings: [
    {
      title: "Reject untrusted path traversal",
      body: "The contributor patch joins the raw header value without validating containment.",
      confidence_score: 0.92,
      priority: 1,
      category: "security",
      code_location: {
        absolute_file_path: "/synthetic/src/contributor.ts",
        line_range: { start: 1, end: 4 },
      },
    },
  ],
  overall_correctness: "patch is incorrect",
  overall_explanation: "Found a high-priority security issue in the contributor patch.",
  overall_confidence_score: 0.92,
});

function gitCommit(cwd: string, message: string) {
  return git(cwd, [
    "-c", "user.name=Contributor",
    "-c", "user.email=contributor@example.invalid",
    "-c", "commit.gpgsign=false",
    "commit", "-m", message,
  ]);
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds a real synthetic Git topology (bare upstream + contributor fork +
 * local tracked project clone) with zero network access and zero real PRs.
 * The fork pushes only to `refs/pull/<N>/head` on the bare upstream, matching
 * how GitHub exposes ownerless external contributor fork PRs.
 */
const CODEX_ACCOUNT = {
  type: "chatgpt" as const,
  accountId: "acct_fixture_harold",
  planType: "pro",
};

const VERIFIED_ACCOUNT_REF = factoryCodingAccountRef({
  kind: "codex",
  account: CODEX_ACCOUNT,
})!;

function makeCodexBackendSummary(options?: {
  models?: NonNullable<BackendSummary["launchpadOptions"]>["models"];
  available?: boolean;
  account?: BackendSummary["account"];
  quotaHeldUntil?: number;
}): BackendSummary {
  return {
    kind: "codex",
    label: "Codex",
    available: options?.available ?? true,
    capabilities: {
      startTurn: true,
      reviewRunner: true,
    },
    account: options?.account === undefined ? CODEX_ACCOUNT : options.account,
    ...(options?.quotaHeldUntil !== undefined ? { quotaHeldUntil: options.quotaHeldUntil } : {}),
    launchpadOptions: {
      reasoningEfforts: ["low", "medium", "high", "xhigh"],
      models: options?.models ?? [
        // Generic default is gpt-6.1-terra low — reproducing the #6040 failure mode
        // if review role selection is bypassed.
        {
          id: "gpt-6.1-terra",
          label: "GPT-6.1-Terra",
          current: true,
          supportsReasoning: true,
          defaultReasoningEffort: "low",
          reasoningEfforts: ["low", "medium", "high"],
        },
        {
          id: "gpt-6.2-sol",
          label: "GPT-6.2-Sol",
          supportsReasoning: true,
          defaultReasoningEffort: "high",
          reasoningEfforts: ["low", "medium", "high", "xhigh"],
        },
        {
          id: "gpt-6.3-astra",
          label: "GPT-6.3-Astra",
          supportsReasoning: true,
          defaultReasoningEffort: "high",
          reasoningEfforts: ["low", "medium", "high", "xhigh"],
        },
      ],
    },
  } as BackendSummary;
}

function makeReviewSetup(
  projectKey: string,
  overrides?: {
    tracked?: boolean;
    reviewModel?: string;
    reviewEffort?: string;
    reviewAccountRef?: string;
    fallbackModel?: string;
    fallbackEffort?: string;
    fallbackAccountRef?: string;
    planDigest?: string;
    attestedPlanDigest?: string;
  },
): PrivatePrReviewSetup {
  const planDigest = overrides?.planDigest ?? "plan-digest-astra-high";
  const reviewModel = overrides && "reviewModel" in overrides ? overrides.reviewModel : "gpt-6.3-astra";
  const reviewEffort = overrides && "reviewEffort" in overrides ? overrides.reviewEffort : "high";
  const reviewAccountRef = overrides && "reviewAccountRef" in overrides ? overrides.reviewAccountRef : VERIFIED_ACCOUNT_REF;
  const fallbackModel = overrides?.fallbackModel;
  return {
    projectKey,
    tracked: overrides?.tracked ?? true,
    plan: {
      digest: planDigest,
      summaries: [],
      holds: [],
    },
    assignment: {
      workflowId: "pr-early",
      attestedPlanDigest: overrides && "attestedPlanDigest" in overrides ? overrides.attestedPlanDigest : planDigest,
    },
    automation: {
      mode: "observe",
      paused: false,
      excludedThreadRefs: [],
      repairAuthority: "ask",
      mergeAuthority: "observe",
      spendUsd: 20,
      turnMaxUsd: 5,
      models: {
        ...(reviewModel ? { review: reviewModel } : {}),
        ...(fallbackModel ? { fallback: fallbackModel } : {}),
      },
      modelOptions: {
        ...(reviewModel
          ? {
              review: {
                ...(reviewAccountRef !== undefined ? { accountRef: reviewAccountRef } : {}),
                ...(reviewEffort !== undefined ? { reasoningEffort: reviewEffort } : {}),
              },
            }
          : {}),
        ...(fallbackModel
          ? {
              fallback: {
                ...(overrides?.fallbackAccountRef !== undefined
                  ? { accountRef: overrides.fallbackAccountRef }
                  : { accountRef: VERIFIED_ACCOUNT_REF }),
                ...(overrides?.fallbackEffort !== undefined ? { reasoningEffort: overrides.fallbackEffort } : {}),
              },
            }
          : {}),
      },
    },
  };
}

function makeCodingOwner(backends: () => BackendSummary[]): CodingOwner {
  return {
    listBackends: async () => ({ backends: backends(), fetchedAt: Date.now() }),
    factoryClaudeAccount: () => undefined,
    factoryReviewerSupported: (kind) => kind === "codex",
    codexThreadProvider: () => undefined,
    factoryUsageWindows: () => [],
  };
}

async function createSyntheticForkFixture(options?: {
  hasOwningThread?: boolean;
  liveSnapshotOverrides?: Partial<GithubPrLiveSnapshot>;
  setupOverrides?: Parameters<typeof makeReviewSetup>[1];
  backends?: () => BackendSummary[];
  rules?: () => StoredTurnRoutingRule[];
}) {
  const root = await mkdtemp(path.join(tmpdir(), "factory-private-pr-review-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));

  const bareUpstream = path.join(root, "upstream.git");
  const forkCheckout = path.join(root, "fork-author");
  const localProject = path.join(root, "local-project");
  const hookMarker = path.join(root, "hook-executed.marker");
  const trapHooksDir = path.join(root, "trap-hooks");

  await mkdir(bareUpstream, { recursive: true });
  await mkdir(trapHooksDir, { recursive: true });
  await git(bareUpstream, ["init", "--bare", "--template=", "-b", "main"]);

  // Seed base commit on main and push to bare upstream.
  await git(root, ["clone", "--template=", bareUpstream, localProject]);
  await writeFile(path.join(localProject, "README.md"), "base repo\n");
  await git(localProject, ["add", "README.md"]);
  await gitCommit(localProject, "initial base");
  await git(localProject, ["branch", "-M", "main"]);
  await git(localProject, ["push", "-u", "origin", "main"]);
  const baseOid = (await git(localProject, ["rev-parse", "HEAD"])).trim().toLowerCase();

  // Create a contributor fork clone and push a PR commit ONLY to refs/pull/42/head.
  await git(root, ["clone", "--template=", bareUpstream, forkCheckout]);
  await git(forkCheckout, ["checkout", "-b", "contrib-fix"]);
  await writeFile(path.join(forkCheckout, "contributor.ts"), "export const value = 1;\n");
  await git(forkCheckout, ["add", "contributor.ts"]);
  await gitCommit(forkCheckout, "contributor fork change");
  const headOid = (await git(forkCheckout, ["rev-parse", "HEAD"])).trim().toLowerCase();
  await git(forkCheckout, ["push", "origin", `HEAD:refs/pull/${PR_NUMBER}/head`]);

  // Configure localProject's origin URL to a synthetic GitHub slug (never contacted),
  // install trap hooks to verify core.hooksPath=/dev/null isolation, and dirty the working tree.
  await git(localProject, ["remote", "set-url", "origin", `https://github.com/${REPO}.git`]);
  const hookScript = `#!/bin/sh\necho fired >> "${hookMarker}"\n`;
  for (const name of ["reference-transaction", "post-checkout", "pre-auto-gc"]) {
    const hookFile = path.join(trapHooksDir, name);
    await writeFile(hookFile, hookScript);
    await chmod(hookFile, 0o755);
  }
  await git(localProject, ["config", "core.hooksPath", trapHooksDir]);
  await writeFile(path.join(localProject, "local-dirty.txt"), "operator local edits\n");

  // Local Git runner rewrites ONLY `fetch` URLs to the local bare repo while keeping
  // `remote get-url` returning the synthetic GitHub URL (100% offline, real Git objects).
  const fetchRewritingGitRunner: PrivatePrReviewGitRunner = (cwd, args, opts) => {
    const hasFetch = args.includes("fetch");
    const finalArgs = hasFetch
      ? ["-c", `url.${bareUpstream}.insteadOf=https://github.com/${REPO}.git`, ...args]
      : args;
    return runGitCommand(cwd, finalArgs, opts);
  };

  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const state = createTempStateDb("factory-private-pr-review-db-");
  let db = openFreshStateDb(state.dbPath);
  let activeRegistry: ReturnType<typeof createDesktopBackendRegistry> | undefined;
  onTestFinished(async () => {
    await activeRegistry?.close();
    db.close();
    removeTempStateDbDir(state.tempDir);
  });

  const projectKey = `directory:${localProject}`;
  let leaseHeld = true;
  let hasOwningThread = options?.hasOwningThread ?? false;
  let currentLiveHead = headOid;
  let currentLiveBase = baseOid;
  let currentLifecycle: GithubPrLiveSnapshot["lifecycle"] = "open";
  let currentSetup = makeReviewSetup(projectKey, options?.setupOverrides);
  let currentBackends = options?.backends ?? (() => [makeCodexBackendSummary()]);
  let currentRules = options?.rules ?? (() => [] as StoredTurnRoutingRule[]);
  let runtimeGeneration = 0;
  const settledEvents: Array<{ projectKey: string; repository: string; prNumber: number; headOid: string }> = [];

  const createLiveSnapshot = (): GithubPrLiveSnapshot => ({
    title: "External contributor fix",
    lifecycle: currentLifecycle,
    draft: false,
    isCrossRepository: true,
    firstParty: false,
    headRefName: "contrib-fix",
    baseRefName: "main",
    headOid: currentLiveHead,
    baseOid: currentLiveBase,
    checksPassedAtHead: true,
    mergeableState: "clean",
    reviewDecision: "review_required",
    humanApprovals: [],
    reviewComments: [],
    changedFiles: ["contributor.ts"],
    additions: 1,
    deletions: 0,
    fileCount: 1,
    ...options?.liveSnapshotOverrides,
  });

  const readLivePrSnapshot = vi.fn(async () => createLiveSnapshot());

  const createRuntime = (clientOptions?: ConstructorParameters<typeof MockBackendClient>[0]) => {
    const client = new MockBackendClient({
      initializeResult: { methods: ["thread/start", "turn/start"] },
      startThreadResult: { threadId: REVIEWER_THREAD_ID },
      ...clientOptions,
    });
    vi.spyOn(client, "readConfiguredMcpServerNames").mockResolvedValue(["github-publisher", "linear"]);
    const overlayStore = new SqliteOverlayStore(db);
    setDesktopOverlayStoreForTests(overlayStore);
    const registry = createDesktopBackendRegistry({
      codexClient: client,
      overlayStore,
    });
    activeRegistry = registry;
    const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(db));
    registry.onEvent((event) => {
      const completed = completedThreadReview(event);
      if (completed) reviews.importEntry(completed.identity, completed.entry, "live");
    });
    const store = new SqliteFactoryPrivatePrReviewStore(db);
    const runtimeId = `private-review-owner-${++runtimeGeneration}`;
    const service = new FactoryPrivatePrReview({
      leaseHeld: () => leaseHeld,
      resolveProjectPath: async (key) => (key === projectKey ? localProject : undefined),
      originMatches: async (dir, repo) => dir === localProject && repo.toLowerCase() === REPO.toLowerCase(),
      hasOwningThread: () => hasOwningThread,
      readLivePrSnapshot,
      selectReviewModel: async ({ projectKey: requestedProjectKey }) => selectPrivatePrReviewTarget({
        projectKey: requestedProjectKey,
        setup: currentSetup,
        owner: makeCodingOwner(currentBackends),
        readRules: currentRules,
      }),
      prepareRevision: (params) => prepareExactPrivatePrRevision({
        ...params,
        runGit: fetchRewritingGitRunner,
      }),
      startReview: (pin) => registry.startPinnedPrivatePrReview(pin),
      store,
      runtimeId,
      onSettled: (event) => {
        settledEvents.push({
          projectKey: event.projectKey,
          repository: event.repository,
          prNumber: event.prNumber,
          headOid: event.headOid,
        });
      },
    });
    return { client, registry, overlayStore, reviews, store, service, runtimeId };
  };

  let runtime = createRuntime();

  const pushNewForkCommit = async (content: string, message: string): Promise<string> => {
    await writeFile(path.join(forkCheckout, "contributor.ts"), content);
    await git(forkCheckout, ["add", "contributor.ts"]);
    await gitCommit(forkCheckout, message);
    const nextHead = (await git(forkCheckout, ["rev-parse", "HEAD"])).trim().toLowerCase();
    await git(forkCheckout, ["push", "--force", "origin", `HEAD:refs/pull/${PR_NUMBER}/head`]);
    return nextHead;
  };

  const finishTurn = async (
    turnId: string,
    output?: string,
    method: "turn/completed" | "turn/failed" | "turn/cancelled" = "turn/completed",
    reported?: { model?: string; effort?: string },
  ) => {
    const lastTurnCall = runtime.client.lastStartTurnParams;
    const observed = reported === undefined
      ? {
          ...(lastTurnCall?.model ? { model: lastTurnCall.model } : {}),
          ...(lastTurnCall?.reasoningEffort ? { effort: lastTurnCall.reasoningEffort } : {}),
        }
      : reported;
    if (output !== undefined) {
      await runtime.client.emit({
        method: "item/completed",
        params: {
          threadId: REVIEWER_THREAD_ID,
          turnId,
          item: { id: "private-review-output", type: "agentMessage", text: output },
        },
      });
    }
    if (method === "turn/failed") {
      await runtime.client.emit({
        method,
        params: {
          threadId: REVIEWER_THREAD_ID,
          turnId,
          turn: { id: turnId, status: "failed", error: { message: "Reviewer runtime failed" } },
        },
      });
    } else if (method === "turn/cancelled") {
      await runtime.client.emit({
        method,
        params: {
          threadId: REVIEWER_THREAD_ID,
          turnId,
          turn: { id: turnId, status: "cancelled" },
        },
      });
    } else {
      await runtime.client.emit({
        method,
        params: {
          threadId: REVIEWER_THREAD_ID,
          turnId,
          turn: {
            id: turnId,
            status: "completed",
            output: [],
            ...(observed.model ? { model: observed.model } : {}),
            ...(observed.effort ? { effort: observed.effort } : {}),
          },
        },
      });
    }
  };

  return {
    root,
    bareUpstream,
    forkCheckout,
    localProject,
    hookMarker,
    projectKey,
    baseOid,
    headOid,
    readLivePrSnapshot,
    settledEvents,
    pushNewForkCommit,
    finishTurn,
    setSetup(overrides: Parameters<typeof makeReviewSetup>[1]) {
      currentSetup = makeReviewSetup(projectKey, overrides);
    },
    setBackends(fn: () => BackendSummary[]) {
      currentBackends = fn;
    },
    setRules(fn: () => StoredTurnRoutingRule[]) {
      currentRules = fn;
    },
    setLease(value: boolean) {
      leaseHeld = value;
    },
    setHasOwningThread(value: boolean) {
      hasOwningThread = value;
    },
    setLiveHead(oid: string) {
      currentLiveHead = oid.toLowerCase();
    },
    setLiveBase(oid: string) {
      currentLiveBase = oid.toLowerCase();
    },
    setLifecycle(lifecycle: GithubPrLiveSnapshot["lifecycle"]) {
      currentLifecycle = lifecycle;
    },
    get db() {
      return db;
    },
    get client() {
      return runtime.client;
    },
    get registry() {
      return runtime.registry;
    },
    get overlayStore() {
      return runtime.overlayStore;
    },
    get reviews() {
      return runtime.reviews;
    },
    get store() {
      return runtime.store;
    },
    get service() {
      return runtime.service;
    },
    async restart(clientOptions?: ConstructorParameters<typeof MockBackendClient>[0]) {
      await runtime.registry.close();
      db.close();
      db = openFreshStateDb(state.dbPath);
      runtime = createRuntime(clientOptions);
    },
  };
}

function makeThreadReview(overrides: Partial<ThreadReview> & { id: string; headCommit: string }): ThreadReview {
  return {
    id: overrides.id,
    sourceKey: overrides.sourceKey ?? `review:${overrides.id}`,
    backend: "codex",
    threadId: UNRELATED_THREAD_ID,
    status: overrides.status ?? "handled",
    origin: overrides.origin,
    createdAt: overrides.createdAt ?? 1_700_000_000_000,
    updatedAt: overrides.updatedAt ?? 1_700_000_000_000,
    title: overrides.title ?? "Managed review",
    summary: overrides.summary ?? "Reviewed commit.",
    items: overrides.items ?? [],
    ...(overrides.couldNotRun ? { couldNotRun: overrides.couldNotRun } : {}),
    ...(overrides.fixedThroughCommit ? { fixedThroughCommit: overrides.fixedThroughCommit } : {}),
    context: {
      workspacePath: "/synthetic/fixture",
      headCommit: overrides.headCommit,
      pullRequest: {
        provider: "github.com",
        org: "northwind-labs",
        repo: "fixture",
        number: PR_NUMBER,
        url: PR_URL,
      },
    },
  };
}

describe("operator-requested private PR review-only path", () => {
  it("reviews an ownerless fork PR at its exact head in read-only isolation without touching working tree, hooks, unrelated threads, or GitHub", async () => {
    const h = await createSyntheticForkFixture();

    // Confirm an unrelated implementation thread has zero overlay/review mutation.
    const unrelatedOverlayBefore = await h.overlayStore.getThreadOverlayState({
      backend: "codex",
      threadId: UNRELATED_THREAD_ID,
    });

    const headBefore = (await git(h.localProject, ["rev-parse", "HEAD"])).trim();
    const branchesBefore = (await git(h.localProject, ["for-each-ref", "refs/heads"])).trim();
    const statusBefore = (await git(h.localProject, ["status", "--porcelain"])).trim();
    const worktreesBefore = (await git(h.localProject, ["worktree", "list", "--porcelain"])).trim();

    resetSqliteWriteMetrics();
    const { result: started, writes: lifecycleWrites } = await measureSqliteWrites(async () => {
      const response = await handleOutpostCommand(
        { factoryPrivatePrReview: h.service } as unknown as Parameters<typeof handleOutpostCommand>[0],
        "factory-private-pr-review",
        {
          action: "start",
          projectKey: h.projectKey,
          repository: REPO,
          prNumber: PR_NUMBER,
          expectedHeadSha: h.headOid,
        },
      ) as Awaited<ReturnType<FactoryPrivatePrReview["start"]>>;
      expect(response.status).toBe("started");
      if (response.status !== "started") throw new Error("Expected started status");
      await h.finishTurn(response.record.turnId!, CLEAR_OUTPUT);
      return response;
    });
    expectSqliteWriteBudget({
      scenario: "factory-private-pr-review-complete",
      note: "Claim, observeStarted, and observeSettled for one isolated private contributor PR review",
      writes: lifecycleWrites,
    });

    // Git isolation: exact objects fetched without checkout, worktrees, branch creation,
    // FETCH_HEAD writes, dirty-tree changes, leftover temp refs, or Git hook execution.
    expect((await git(h.localProject, ["rev-parse", "HEAD"])).trim()).toBe(headBefore);
    expect((await git(h.localProject, ["for-each-ref", "refs/heads"])).trim()).toBe(branchesBefore);
    expect((await git(h.localProject, ["status", "--porcelain"])).trim()).toBe(statusBefore);
    expect((await git(h.localProject, ["worktree", "list", "--porcelain"])).trim()).toBe(worktreesBefore);
    expect(await readFile(path.join(h.localProject, "local-dirty.txt"), "utf8")).toBe("operator local edits\n");
    expect(await fileExists(path.join(h.localProject, "contributor.ts"))).toBe(false);
    expect(await fileExists(path.join(h.localProject, ".git", "FETCH_HEAD"))).toBe(false);
    expect(await fileExists(h.hookMarker)).toBe(false);
    expect((await git(h.localProject, ["for-each-ref", "refs/pwragent/private-review-fetch"])).trim()).toBe("");
    await h.service.waitForPendingPinCleanups();
    expect((await git(h.localProject, ["for-each-ref", "refs/pwragent/"])).trim()).toBe("");

    // Codex subagent isolation: ephemeral read-only sandbox, never approvals,
    // inherited MCP servers disabled, web_search disabled, hooks/multi_agent disabled,
    // AND authorized project review model/effort (gpt-6.3-astra high, NOT generic gpt-6.1-terra low).
    expect(h.client.lastStartThreadParams).toMatchObject({
      cwd: h.localProject,
      sandbox: "read-only",
      approvalPolicy: "never",
      ephemeral: true,
      model: "gpt-6.3-astra",
      reasoningEffort: "high",
      config: {
        web_search: "disabled",
        mcp_servers: {
          "github-publisher": { enabled: false },
          linear: { enabled: false },
        },
        features: {
          hooks: false,
          multi_agent: false,
          multi_agent_v2: false,
          enable_fanout: false,
        },
      },
    });
    expect(h.client.lastStartTurnParams).toMatchObject({
      model: "gpt-6.3-astra",
      reasoningEffort: "high",
    });
    const promptText = JSON.stringify(h.client.lastStartTurnParams);
    expect(promptText).toContain(`${h.baseOid}..${h.headOid}`);
    expect(promptText).toContain("git --no-replace-objects");
    expect(promptText).toContain("Do NOT execute, build, test, install, or run any contributor code");
    expect(promptText).toContain("post comments, submit GitHub reviews, approve, schedule, or merge");

    // Requested vs actual model/effort and selection reason recorded with review evidence.
    const settledRecord = h.store.read(started.record.id);
    expect(settledRecord?.modelEvidence).toMatchObject({
      role: "review",
      slot: "review",
      selectionSource: "project_review_default",
      accountRef: VERIFIED_ACCOUNT_REF,
      requestedBackend: "codex",
      requestedModel: "gpt-6.3-astra",
      requestedEffort: "high",
      actualBackend: "codex",
      actualModel: "gpt-6.3-astra",
      actualEffort: "high",
    });
    expect(settledRecord?.modelEvidence?.selectionReason).toContain("project authorized review role");

    // Zero unrelated thread attachment, zero ThreadReview noise, zero Auto-fix arming.
    expect(await h.overlayStore.getThreadOverlayState({
      backend: "codex",
      threadId: UNRELATED_THREAD_ID,
    })).toEqual(unrelatedOverlayBefore);
    expect(h.reviews.list({ backend: "codex", threadId: UNRELATED_THREAD_ID, status: "all" })).toEqual([]);
    expect(getReviewAutoFixArming().takeOnCompletion({ backend: "codex", threadId: UNRELATED_THREAD_ID }, started.record.turnId!)).toBe(false);
    expect(h.settledEvents).toHaveLength(1);
    expect(h.settledEvents[0]).toMatchObject({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      headOid: h.headOid,
    });

    // Valid settled evidence recorded and surfaced to both status, Factory local PR state,
    // and resolveFactoryPrReviewCoverage.
    const statusAfter = await handleOutpostCommand(
      { factoryPrivatePrReview: h.service } as unknown as Parameters<typeof handleOutpostCommand>[0],
      "factory-private-pr-review",
      {
        action: "status",
        projectKey: h.projectKey,
        repository: REPO,
        prNumber: PR_NUMBER,
      },
    ) as Awaited<ReturnType<FactoryPrivatePrReview["status"]>>;
    expect(statusAfter.coversCurrentHead).toBe(true);
    expect(statusAfter.openFindings).toBe(0);
    expect(statusAfter.latestValid?.result).toBe("clear");
    expect(statusAfter.latestValid?.isFork).toBe(true);
    expect(statusAfter.latestValid?.headOid).toBe(h.headOid);

    const localStates = await collectFactoryLocalPrStates(
      { host: "github.com", owner: "northwind-labs", name: "fixture" },
      [{ number: PR_NUMBER, headOid: h.headOid, baseOid: h.baseOid }],
      Date.now(),
      {
        linkedThreadKeys: () => undefined,
        readOverlays: async () => ({}),
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: () => [],
        readPrivatePrReviews: (repo, num) => h.service.listForPr(`${repo.owner}/${repo.name}`, num),
      },
    );
    const localState = localStates.get(PR_NUMBER);
    expect(localState).toMatchObject({
      threads: [],
      managedReview: "settled",
      reviewCoverage: {
        mode: "exact_head",
        verdict: "covered",
        reviewedHead: h.headOid,
        currentHead: h.headOid,
      },
    });

    const coverage = await resolveFactoryPrReviewCoverage({
      repository: REPO,
      prNumber: PR_NUMBER,
      currentHeadSha: h.headOid,
      baseSha: h.baseOid,
      reviews: [],
      privateReviews: h.service.listForPr(REPO, PR_NUMBER),
    });
    expect(coverage.coversCurrentHead).toBe(true);
    expect(coverage.openBlockers).toBe(0);
    expect(coverage.settledReviews).toEqual([
      expect.objectContaining({
        id: `private-pr-review:${started.record.id}`,
        status: "handled",
        headCommit: h.headOid,
        openFindings: 0,
        evidenceKind: "managed_review",
        scope: "private_review_only",
      }),
    ]);
  });

  it("records valid structured findings as open managed evidence without enabling repairs or clearing coverage", async () => {
    const h = await createSyntheticForkFixture();
    const started = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(started.status).toBe("started");
    if (started.status !== "started") return;
    await h.finishTurn(started.record.turnId!, FINDINGS_OUTPUT);

    const record = h.store.read(started.record.id);
    expect(record?.result).toBe("findings");
    expect(record?.findingCount).toBe(1);
    // Profile SQLite stores only structured metadata (zero assistant prose columns).
    const columns = (h.db.raw.prepare("PRAGMA table_info(factory_private_pr_reviews)").all() as Array<{ name: string }>)
      .map((c) => c.name);
    expect(columns).not.toContain("summary");
    expect(columns).not.toContain("findings_json");
    expect(columns).toContain("finding_count");
    expect(getReviewAutoFixArming().takeOnCompletion({ backend: "codex", threadId: REVIEWER_THREAD_ID }, started.record.turnId!)).toBe(false);

    const coverage = await resolveFactoryPrReviewCoverage({
      repository: REPO,
      prNumber: PR_NUMBER,
      currentHeadSha: h.headOid,
      reviews: [],
      privateReviews: h.service.listForPr(REPO, PR_NUMBER),
    });
    expect(coverage.coversCurrentHead).toBe(false);
    expect(coverage.openBlockers).toBe(1);
    expect(coverage.coverage?.reasonCode).toBe("open_findings");

    const localStates = await collectFactoryLocalPrStates(
      { host: "github.com", owner: "northwind-labs", name: "fixture" },
      [{ number: PR_NUMBER, headOid: h.headOid, baseOid: h.baseOid }],
      Date.now(),
      {
        linkedThreadKeys: () => undefined,
        readOverlays: async () => ({}),
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: () => [],
        readPrivatePrReviews: (repo, num) => h.service.listForPr(`${repo.owner}/${repo.name}`, num),
      },
    );
    expect(localStates.get(PR_NUMBER)).toMatchObject({
      threads: [],
      managedReview: "open_findings",
      openReviewFindings: 1,
    });
  });

  it("fences changed heads before fetch, during refs/pull fetch, during beforeTurn, and after settlement", async () => {
    const h = await createSyntheticForkFixture();
    const staleSha = "f".repeat(40);

    // 1. Stale expectedHeadSha rejected before any Git or provider calls.
    const staleExpected = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: staleSha,
    });
    expect(staleExpected).toMatchObject({
      status: "stale_head",
      expectedHeadSha: staleSha,
      currentHeadOid: h.headOid,
    });
    expect(h.client.startTurnCallCount).toBe(0);
    expect(h.client.lastStartThreadParams).toBeUndefined();

    // 2. Fork ref moved between GitHub snapshot and Git fetch -> stale_head, temp ref cleaned up.
    const movedHead1 = await h.pushNewForkCommit("export const value = 2;\n", "fork force-push 1");
    const staleFetch = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(staleFetch).toMatchObject({
      status: "stale_head",
      expectedHeadSha: h.headOid,
      currentHeadOid: movedHead1,
    });
    expect((await git(h.localProject, ["for-each-ref", "refs/pwragent/private-review-fetch"])).trim()).toBe("");
    expect(h.client.startTurnCallCount).toBe(0);
    expect(h.client.lastStartThreadParams).toBeUndefined();

    // 3. Head moves during beforeTurn (second snapshot check) -> stale_head, row refused, 0 turns started.
    h.setLiveHead(movedHead1);
    const movedHead2 = await h.pushNewForkCommit("export const value = 3;\n", "fork force-push 2");
    // Ensure movedHead1 is fetched by updating snapshot only on the second read (inside beforeTurn).
    // First push movedHead1 back temporarily for fetch, then advance live snapshot on second call.
    await git(h.forkCheckout, ["push", "--force", "origin", `${movedHead1}:refs/pull/${PR_NUMBER}/head`]);
    let snapshotReads = 0;
    h.readLivePrSnapshot.mockImplementation(async () => {
      snapshotReads += 1;
      const head = snapshotReads === 1 ? movedHead1 : movedHead2;
      return {
        title: "External contributor fix",
        lifecycle: "open",
        draft: false,
        isCrossRepository: true,
        firstParty: false,
        headRefName: "contrib-fix",
        baseRefName: "main",
        headOid: head,
        baseOid: h.baseOid,
        checksPassedAtHead: true,
        mergeableState: "clean",
        humanApprovals: [],
        reviewComments: [],
        changedFiles: ["contributor.ts"],
        additions: 1,
        deletions: 0,
        fileCount: 1,
      };
    });
    const staleBeforeTurn = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: movedHead1,
    });
    expect(staleBeforeTurn).toMatchObject({
      status: "stale_head",
      expectedHeadSha: movedHead1,
      currentHeadOid: movedHead2,
    });
    expect(h.client.startTurnCallCount).toBe(0);
    const refusedRow = h.store.read(factoryPrivatePrReviewId({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      headOid: movedHead1,
      baseOid: h.baseOid,
    }));
    expect(refusedRow?.result).toBe("refused");

    // 4. Settle a valid clear review on movedHead2, then advance to movedHead3 -> coverage invalidates.
    await git(h.forkCheckout, ["push", "--force", "origin", `${movedHead2}:refs/pull/${PR_NUMBER}/head`]);
    h.readLivePrSnapshot.mockImplementation(async () => ({
      title: "External contributor fix",
      lifecycle: "open",
      draft: false,
      isCrossRepository: true,
      firstParty: false,
      headRefName: "contrib-fix",
      baseRefName: "main",
      headOid: movedHead2,
      baseOid: h.baseOid,
      checksPassedAtHead: true,
      mergeableState: "clean",
      humanApprovals: [],
      reviewComments: [],
      changedFiles: ["contributor.ts"],
      additions: 1,
      deletions: 0,
      fileCount: 1,
    }));
    const settledStart = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: movedHead2,
    });
    expect(settledStart.status).toBe("started");
    if (settledStart.status !== "started") return;
    await h.finishTurn(settledStart.record.turnId!, CLEAR_OUTPUT);

    const movedHead3 = await h.pushNewForkCommit("export const value = 4;\n", "fork force-push 3");
    const postMoveCoverage = await resolveFactoryPrReviewCoverage({
      repository: REPO,
      prNumber: PR_NUMBER,
      currentHeadSha: movedHead3,
      baseSha: h.baseOid,
      reviews: [],
      privateReviews: h.service.listForPr(REPO, PR_NUMBER),
    });
    expect(postMoveCoverage.coversCurrentHead).toBe(false);
    expect(postMoveCoverage.coverage?.reasonCode).toBe("strict_head_moved");
  });

  it("deduplicates concurrent, active, settled, and post-restart uncertain requests with zero duplicate writes", async () => {
    const h = await createSyntheticForkFixture();
    const entered = createDeferred<void>();
    const startGate = createDeferred<void>();
    const realStart = h.registry.startPinnedPrivatePrReview.bind(h.registry);
    vi.spyOn(h.registry, "startPinnedPrivatePrReview").mockImplementationOnce(async (pin) => {
      entered.resolve();
      await startGate.promise;
      return await realStart(pin);
    });

    // Overlapping concurrent requests for the same PR head.
    const firstPromise = h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    // Wait until the first call has claimed the SQLite row and entered startPinnedPrivatePrReview.
    await entered.promise;
    const secondWhileStarting = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(secondWhileStarting.status).toBe("already_running");

    startGate.resolve();
    const first = await firstPromise;
    expect(first.status).toBe("started");
    if (first.status !== "started") return;
    expect(h.client.startTurnCallCount).toBe(1);

    // Duplicate while running + status read perform zero SQLite writes.
    resetSqliteWriteMetrics();
    const { writes: readOnlyWrites } = await measureSqliteWrites(async () => {
      const dupRunning = await h.service.start({
        projectKey: h.projectKey,
        repository: REPO,
        prNumber: PR_NUMBER,
        expectedHeadSha: h.headOid,
      });
      expect(dupRunning.status).toBe("already_running");
      const status = h.service.status({
        projectKey: h.projectKey,
        repository: REPO,
        prNumber: PR_NUMBER,
        currentHeadOid: h.headOid,
      });
      expect(status.active?.id).toBe(first.record.id);
      expect(status.coversCurrentHead).toBe(false);
    });
    expectSqliteWriteBudget({
      scenario: "factory-private-pr-review-status",
      note: "Duplicate active start + status read for private contributor PR review",
      writes: readOnlyWrites,
    });

    // Guarded recovery rejects abandoning an actively running attempt in this runtime.
    await expect(h.service.abandon({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      reviewAttemptId: first.record.id,
    })).rejects.toThrow(/still running/);

    // Restart while active -> fenced as uncertain, never starts a duplicate turn.
    await h.restart();
    const afterRestart = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(afterRestart.status).toBe("uncertain");
    expect(h.client.startTurnCallCount).toBe(0);

    // Operator recovers the abandoned post-restart claim via the guarded abandon command.
    const abandoned = await handleOutpostCommand(
      { factoryPrivatePrReview: h.service } as unknown as Parameters<typeof handleOutpostCommand>[0],
      "factory-private-pr-review",
      {
        action: "abandon",
        projectKey: h.projectKey,
        repository: REPO,
        prNumber: PR_NUMBER,
        reviewAttemptId: first.record.id,
      },
    ) as Awaited<ReturnType<FactoryPrivatePrReview["abandon"]>>;
    expect(abandoned.abandoned).toBe(true);
    expect(abandoned.record.result).toBe("cancelled");

    // Settle a fresh head and confirm duplicate requests after clear return already_reviewed.
    const nextHead = await h.pushNewForkCommit("export const value = 99;\n", "fresh head");
    h.setLiveHead(nextHead);
    const freshStart = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: nextHead,
    });
    expect(freshStart.status).toBe("started");
    if (freshStart.status !== "started") return;
    await h.finishTurn(freshStart.record.turnId!, CLEAR_OUTPUT);

    // Verify status uses the live PR head (not stale expectedHeadSha) and surfaces mismatch separately.
    const staleStatus = await handleOutpostCommand(
      { factoryPrivatePrReview: h.service } as unknown as Parameters<typeof handleOutpostCommand>[0],
      "factory-private-pr-review",
      {
        action: "status",
        projectKey: h.projectKey,
        repository: REPO,
        prNumber: PR_NUMBER,
        expectedHeadSha: h.headOid,
      },
    ) as Awaited<ReturnType<FactoryPrivatePrReview["status"]>>;
    expect(staleStatus.currentHeadOid).toBe(nextHead);
    expect(staleStatus.expectedHeadSha).toBe(h.headOid);
    expect(staleStatus.headMatchesExpected).toBe(false);
    expect(staleStatus.coversCurrentHead).toBe(true);

    // If live GitHub moves to a newer head while caller passes old reviewed expectedHeadSha,
    // status must NOT claim coversCurrentHead for the old expectedHeadSha.
    const unreviewedHead = await h.pushNewForkCommit("export const value = 100;\n", "unreviewed head");
    h.setLiveHead(unreviewedHead);
    const movedStatus = await handleOutpostCommand(
      { factoryPrivatePrReview: h.service } as unknown as Parameters<typeof handleOutpostCommand>[0],
      "factory-private-pr-review",
      {
        action: "status",
        projectKey: h.projectKey,
        repository: REPO,
        prNumber: PR_NUMBER,
        expectedHeadSha: nextHead,
      },
    ) as Awaited<ReturnType<FactoryPrivatePrReview["status"]>>;
    expect(movedStatus.currentHeadOid).toBe(unreviewedHead);
    expect(movedStatus.headMatchesExpected).toBe(false);
    expect(movedStatus.coversCurrentHead).toBe(false);

    // Restore live head to nextHead to verify already_reviewed deduplication.
    h.setLiveHead(nextHead);
    const turnCallsBeforeDup = h.client.startTurnCallCount;
    const dupSettled = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: nextHead,
    });
    expect(dupSettled.status).toBe("already_reviewed");
    expect(h.client.startTurnCallCount).toBe(turnCallsBeforeDup);

    // Verify no permanent private review pin refs remain in the local repository.
    await h.service.waitForPendingPinCleanups();
    const remainingPinRefs = (await git(h.localProject, ["for-each-ref", "refs/pwragent/"])).trim();
    expect(remainingPinRefs).toBe("");
  });

  it("refuses to record partial, malformed, prose-only, could_not_run, failed, or cancelled results as valid settled evidence, and allows operator retry", async () => {
    const invalidCases: Array<{
      name: string;
      output?: string;
      method?: "turn/completed" | "turn/failed" | "turn/cancelled";
      expectedResult: "inconclusive" | "failed" | "cancelled";
    }> = [
      {
        name: "damaged truncated JSON with recoverable finding",
        output: "{\"findings\":[{\"title\":\"Broken JSON\",\"body\":\"Incomplete\",\"confidence_score\":0.9,\"priority\":1,\"code_location\":{\"absolute_file_path\":\"a.ts\",\"line_range\":{\"start\":1,\"end\":2}}}],\"overall_correctness\":\"patch is inc",
        expectedResult: "inconclusive",
      },
      {
        name: "plain prose ad hoc opinion without JSON schema",
        output: "Looks good to me! Ship it.",
        expectedResult: "inconclusive",
      },
      {
        name: "ambiguous overall_correctness without findings",
        output: JSON.stringify({
          findings: [],
          overall_correctness: "patch is incorrect",
          overall_explanation: "Something feels off but no findings listed.",
        }),
        expectedResult: "inconclusive",
      },
      {
        name: "could_not_run structured response",
        output: JSON.stringify({
          status: "could_not_run",
          explanation: "Repository objects were incomplete.",
        }),
        expectedResult: "inconclusive",
      },
      {
        name: "provider turn failure",
        method: "turn/failed",
        expectedResult: "failed",
      },
      {
        name: "provider turn cancellation",
        method: "turn/cancelled",
        expectedResult: "cancelled",
      },
    ];

    const h = await createSyntheticForkFixture();

    for (const testCase of invalidCases) {
      const started = await h.service.start({
        projectKey: h.projectKey,
        repository: REPO,
        prNumber: PR_NUMBER,
        expectedHeadSha: h.headOid,
      });
      expect(started.status, testCase.name).toBe("started");
      if (started.status !== "started") continue;

      await h.finishTurn(started.record.turnId!, testCase.output, testCase.method ?? "turn/completed");

      const recorded = h.store.read(started.record.id);
      expect(recorded?.result, testCase.name).toBe(testCase.expectedResult);
      expect(recorded?.findingCount, testCase.name).toBe(0);

      const coverage = await resolveFactoryPrReviewCoverage({
        repository: REPO,
        prNumber: PR_NUMBER,
        currentHeadSha: h.headOid,
        reviews: [],
        privateReviews: h.service.listForPr(REPO, PR_NUMBER),
      });
      expect(coverage.coversCurrentHead, testCase.name).toBe(false);
      expect(coverage.settledReviews, testCase.name).toEqual([]);
      expect(coverage.partialReviews, testCase.name).toHaveLength(1);
    }

    // Also verify untriaged pending candidates and dropped kept candidates fail closed.
    expect(evaluatePrivatePrReviewTerminal({
      method: "turn/completed",
      rawOutput: CLEAR_OUTPUT,
      ledgerCounts: { keep: 0, drop: 0, pending: 1 },
      requestedBackend: "codex",
      requestedModel: "gpt-6.3-astra",
      requestedEffort: "high",
      actualBackend: "codex",
      actualModel: "gpt-6.3-astra",
      actualEffort: "high",
    })).toMatchObject({ result: "inconclusive", validEvidence: false, settled: false });

    expect(evaluatePrivatePrReviewTerminal({
      method: "turn/completed",
      rawOutput: CLEAR_OUTPUT,
      ledgerCounts: { keep: 1, drop: 0, pending: 0 },
      requestedBackend: "codex",
      requestedModel: "gpt-6.3-astra",
      requestedEffort: "high",
      actualBackend: "codex",
      actualModel: "gpt-6.3-astra",
      actualEffort: "high",
    })).toMatchObject({ result: "inconclusive", validEvidence: false, settled: false });

    // Contradictory raw verdict ("patch is correct" with findings) must fail closed.
    expect(evaluatePrivatePrReviewTerminal({
      method: "turn/completed",
      rawOutput: JSON.stringify({
        findings: [{
          title: "Real bug",
          body: "Details",
          confidence_score: 0.9,
          priority: 1,
          code_location: { absolute_file_path: "/synthetic/src/contributor.ts", line_range: { start: 1, end: 2 } },
        }],
        overall_correctness: "patch is correct",
        overall_explanation: "Contradictory verdict.",
      }),
      requestedBackend: "codex",
      requestedModel: "gpt-6.3-astra",
      requestedEffort: "high",
      actualBackend: "codex",
      actualModel: "gpt-6.3-astra",
      actualEffort: "high",
    })).toMatchObject({ result: "inconclusive", validEvidence: false, settled: false });

    // Keeping 2 candidates in the ledger but submitting only 1 finding must fail closed.
    expect(evaluatePrivatePrReviewTerminal({
      method: "turn/completed",
      rawOutput: FINDINGS_OUTPUT,
      ledgerCounts: { keep: 2, drop: 0, pending: 0 },
      keptCandidates: [
        { file: "src/contributor.ts", startLine: 1, endLine: 4 },
        { file: "src/other.ts", startLine: 10, endLine: 15 },
      ],
      requestedBackend: "codex",
      requestedModel: "gpt-6.3-astra",
      requestedEffort: "high",
      actualBackend: "codex",
      actualModel: "gpt-6.3-astra",
      actualEffort: "high",
    })).toMatchObject({ result: "inconclusive", validEvidence: false, settled: false });

    // Keeping 1 candidate in the ledger whose file/line does not match the submitted finding fails closed.
    expect(evaluatePrivatePrReviewTerminal({
      method: "turn/completed",
      rawOutput: FINDINGS_OUTPUT,
      ledgerCounts: { keep: 1, drop: 0, pending: 0 },
      keptCandidates: [
        { file: "src/unrelated.ts", startLine: 50, endLine: 55 },
      ],
      requestedBackend: "codex",
      requestedModel: "gpt-6.3-astra",
      requestedEffort: "high",
      actualBackend: "codex",
      actualModel: "gpt-6.3-astra",
      actualEffort: "high",
    })).toMatchObject({ result: "inconclusive", validEvidence: false, settled: false });

    // After non-evidence failures, the operator can retry the same head and settle cleanly.
    const retry = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(retry.status).toBe("started");
    if (retry.status !== "started") return;
    await h.finishTurn(retry.record.turnId!, CLEAR_OUTPUT);

    const finalCoverage = await resolveFactoryPrReviewCoverage({
      repository: REPO,
      prNumber: PR_NUMBER,
      currentHeadSha: h.headOid,
      reviews: [],
      privateReviews: h.service.listForPr(REPO, PR_NUMBER),
    });
    expect(finalCoverage.coversCurrentHead).toBe(true);
  });

  it("preserves pre-ack and mid-turn reroute deviations, ignores thread/start defaults, handles inline terminal turns, and cleans up unused threads", async () => {
    const h = await createSyntheticForkFixture();

    // 1. thread/start returning model+effort defaults MUST NOT certify a turn whose
    //    turn-level metadata is missing.
    vi.spyOn(h.client, "startThread").mockResolvedValueOnce({
      threadId: REVIEWER_THREAD_ID,
      model: "gpt-6.3-astra",
      reasoningEffort: "high",
    } as { threadId: string });
    const threadDefaultOnly = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(threadDefaultOnly.status).toBe("started");
    if (threadDefaultOnly.status !== "started") return;
    await h.finishTurn(threadDefaultOnly.record.turnId!, CLEAR_OUTPUT, "turn/completed", {});
    expect(h.store.read(threadDefaultOnly.record.id)?.result).toBe("inconclusive");

    // 2. Mid-turn reroute followed by a matching terminal model/effort MUST retain
    //    the sticky mismatch and hold as inconclusive.
    const stickyStart = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(stickyStart.status).toBe("started");
    if (stickyStart.status !== "started") return;
    await h.client.emit({
      method: "turn/modelRerouted",
      params: {
        threadId: REVIEWER_THREAD_ID,
        turnId: stickyStart.record.turnId!,
        fromModel: "gpt-6.3-astra",
        toModel: "gpt-6.2-sol",
        reason: "capacity_fallback",
      },
    });
    await h.finishTurn(stickyStart.record.turnId!, CLEAR_OUTPUT, "turn/completed", {
      model: "gpt-6.3-astra",
      effort: "high",
    });
    const stickyRecord = h.store.read(stickyStart.record.id);
    expect(stickyRecord?.result).toBe("inconclusive");
    expect(stickyRecord?.modelEvidence?.actualModel).toBe("gpt-6.2-sol");

    // 3. Pre-ack reroute arriving BEFORE startTurn resolves MUST be buffered and
    //    kept sticky even when the terminal completion reports Astra High.
    const origStartTurn = h.client.startTurn.bind(h.client);
    vi.spyOn(h.client, "startTurn").mockImplementationOnce(async (params) => {
      await h.client.emit({
        method: "turn/modelRerouted",
        params: {
          threadId: params.threadId,
          turnId: "turn-pre-ack-reroute",
          fromModel: "gpt-6.3-astra",
          toModel: "gpt-6.2-sol",
          reason: "pre_ack_reroute",
        },
      });
      return await origStartTurn(params);
    });
    const preAckStart = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(preAckStart.status).toBe("started");
    if (preAckStart.status !== "started") return;
    await h.finishTurn(preAckStart.record.turnId!, CLEAR_OUTPUT, "turn/completed", {
      model: "gpt-6.3-astra",
      effort: "high",
    });
    // Buffer matched by threadId+turnId (or unturned); verify when turnId matches:
    const preAckExactTurn = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(preAckExactTurn.status).toBe("already_reviewed");

    // Re-test pre-ack reroute on a fresh head where the reroute carries the exact turnId
    // that startTurn will return (matching real Codex event ordering).
    const preAckHead = await h.pushNewForkCommit("export const value = 123;\n", "pre-ack reroute head");
    h.setLiveHead(preAckHead);
    vi.spyOn(h.client, "startTurn").mockImplementationOnce(async (params) => {
      const resolved = await origStartTurn(params);
      await h.client.emit({
        method: "turn/modelRerouted",
        params: {
          threadId: resolved.threadId,
          turnId: resolved.turnId,
          fromModel: "gpt-6.3-astra",
          toModel: "gpt-6.2-sol",
          reason: "pre_ack_reroute",
        },
      });
      return resolved;
    });
    const preAckMatched = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: preAckHead,
    });
    expect(preAckMatched.status).toBe("started");
    if (preAckMatched.status !== "started") return;
    await h.finishTurn(preAckMatched.record.turnId!, CLEAR_OUTPUT, "turn/completed", {
      model: "gpt-6.3-astra",
      effort: "high",
    });
    expect(h.store.read(preAckMatched.record.id)?.result).toBe("inconclusive");
    expect(h.store.read(preAckMatched.record.id)?.modelEvidence?.actualModel).toBe("gpt-6.2-sol");

    // 4. Inline terminal turn/start reply (via onTerminalResult) settles immediately
    //    without leaving an active NULL-result claim.
    vi.spyOn(h.client, "startTurn").mockImplementationOnce(async (params) => {
      const turnParams = params as typeof params & {
        onTerminalResult?: (result: {
          threadId: string;
          turn: { id: string; status: "completed" | "failed" | "interrupted"; error?: { message: string } };
        }) => void;
      };
      turnParams.onTerminalResult?.({
        threadId: params.threadId,
        turn: { id: "inline-failed-turn", status: "failed", error: { message: "Inline failure" } },
      });
      return { threadId: params.threadId, turnId: "inline-failed-turn" };
    });
    const inlineFailed = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: preAckHead,
    });
    expect(inlineFailed.status).toBe("failed");
    expect(h.store.readActiveForPr(REPO, PR_NUMBER)).toBeUndefined();

    // 5. Refused pre-dispatch start (head moves during beforeTurn after startThread)
    //    releases the unused ephemeral thread via discardUnusedThread and leaves no pin refs behind.
    const discardSpy = vi.fn(async () => undefined);
    (h.client as unknown as { discardUnusedThread?: (p: { threadId: string }) => Promise<void> }).discardUnusedThread = discardSpy;
    const movedHead = "f".repeat(40);
    let snapCalls = 0;
    const origSnap = h.readLivePrSnapshot.getMockImplementation();
    h.readLivePrSnapshot.mockImplementation(async () => {
      snapCalls += 1;
      const base = await origSnap!();
      return { ...base, headOid: snapCalls === 1 ? preAckHead : movedHead };
    });
    const refusedStart = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: preAckHead,
    });
    expect(refusedStart.status).toBe("stale_head");
    expect(discardSpy).toHaveBeenCalledWith({ threadId: REVIEWER_THREAD_ID });
    await h.service.waitForPendingPinCleanups();
    expect((await git(h.localProject, ["for-each-ref", "refs/pwragent/"])).trim()).toBe("");
    if (origSnap) h.readLivePrSnapshot.mockImplementation(origSnap);
  });

  it("attributes coverage anchor to the covering private review, scopes board SQLite batching per PR, and distinguishes exhausted rules", async () => {
    const h = await createSyntheticForkFixture();

    // 1. Older handled thread review on oldHead + exact-head private review on h.headOid ->
    //    coverageAnchorReviewId and reviewedHeadSha must point to the covering private review.
    const started = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(started.status).toBe("started");
    if (started.status !== "started") return;
    await h.finishTurn(started.record.turnId!, CLEAR_OUTPUT);

    const oldThreadReview = makeThreadReview({
      id: "older-thread-review",
      headCommit: h.baseOid,
      origin: "automatic",
      status: "handled",
      createdAt: 1_700_000_000_000,
    });
    const resolved = await resolveFactoryPrReviewCoverage({
      repository: REPO,
      prNumber: PR_NUMBER,
      currentHeadSha: h.headOid,
      baseSha: h.baseOid,
      reviews: [oldThreadReview],
      privateReviews: h.service.listForPr(REPO, PR_NUMBER),
    });
    expect(resolved.coversCurrentHead).toBe(true);
    expect(resolved.coverageAnchorReviewId).toBe(`private-pr-review:${started.record.id}`);
    expect(resolved.reviewedHeadSha).toBe(h.headOid);

    // 2. Scoped SQLite board batching via production createBatchedPrivatePrReviewReader:
    //    even after >260 newer attempts on unrelated PRs, PR #42's valid clear evidence
    //    is returned in exactly 1 SQLite query (0 per-PR listForPr calls).
    const baseNow = Date.now() + 10_000;
    for (let i = 0; i < 270; i++) {
      const otherPr = 1000 + i;
      h.store.claim({
        id: `noise-attempt-${i}`,
        projectKey: h.projectKey,
        repository: REPO,
        prNumber: otherPr,
        prUrl: `https://github.com/${REPO}/pull/${otherPr}`,
        headOid: h.headOid,
        baseOid: h.baseOid,
        mergeBaseOid: h.baseOid,
        isFork: true,
        runtimeId: "noise-runtime",
        now: baseNow + i,
      });
      h.store.observeRefused(`noise-attempt-${i}`, baseNow + i + 1);
    }

    const listForPrsSpy = vi.spyOn(h.store, "listForPrs");
    const listForPrSpy = vi.spyOn(h.store, "listForPr");
    const boardPrs = [
      { number: PR_NUMBER, headOid: h.headOid, baseOid: h.baseOid },
      ...Array.from({ length: 49 }, (_, idx) => ({ number: 2000 + idx, headOid: h.headOid, baseOid: h.baseOid })),
    ];
    const readPrivatePrReviews = createBatchedPrivatePrReviewReader(
      () => h.store,
      boardPrs.map((pr) => pr.number),
    );
    const states = await collectFactoryLocalPrStates(
      { host: "github.com", owner: "northwind-labs", name: "fixture" },
      boardPrs,
      Date.now(),
      {
        linkedThreadKeys: () => undefined,
        readOverlays: async () => ({}),
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: () => [],
        readPrivatePrReviews,
      },
    );
    expect(listForPrsSpy).toHaveBeenCalledTimes(1);
    expect(listForPrSpy).toHaveBeenCalledTimes(0);
    expect(states.get(PR_NUMBER)?.managedReview).toBe("settled");

    // 3. Active project rule whose members are all rejected reports exhausted-rule provenance.
    const now = Date.now();
    const exhaustedSelection = await selectPrivatePrReviewTarget({
      projectKey: h.projectKey,
      setup: makeReviewSetup(h.projectKey),
      owner: makeCodingOwner(() => [makeCodexBackendSummary()]),
      readRules: () => [{
        id: "exhausted-review-rule",
        version: 1,
        priority: 100,
        enabled: true,
        factory: { startsAt: now - 60_000, expiresAt: now + 60_000 },
        match: { projectKey: h.projectKey, role: "review", stepKind: "review" },
        set: {},
        group: [{ backend: "codex", model: "gpt-6.1-terra", reasoningEffort: "low" }],
      }],
    });
    expect(exhaustedSelection.ok).toBe(true);
    expect(exhaustedSelection.evidence.selectionReason).toContain("active project review rules had no eligible candidate");
  });

  it("distinguishes ad hoc opinions and partial reviews from managed review evidence across all coverage surfaces", async () => {
    const head = "a".repeat(40);
    const adHocOpinion = makeThreadReview({
      id: "ad-hoc-1",
      headCommit: head,
      origin: "explicit",
      status: "handled",
      title: "Ad hoc opinion",
      summary: "LGTM from manual record_review.",
    });
    const partialReview = makeThreadReview({
      id: "partial-1",
      headCommit: head,
      origin: "automatic",
      status: "handled",
      title: "Partial review · 1 finding",
      summary: "Truncated JSON recovered partially.",
      items: [],
    });
    const failedReview = makeThreadReview({
      id: "failed-1",
      headCommit: head,
      origin: "automatic",
      status: "handled",
      title: "Review failed",
      couldNotRun: { reason: "missing_context", explanation: "Missing commit" },
    });

    expect(classifyReviewEvidence(adHocOpinion)).toBe("ad_hoc_opinion");
    expect(classifyReviewEvidence(partialReview)).toBe("partial_or_invalid");
    expect(classifyReviewEvidence(failedReview)).toBe("partial_or_invalid");

    // None of these may anchor coverage.
    expect(selectReviewCoverageAnchor([adHocOpinion, partialReview, failedReview])).toBeUndefined();

    // Factory local PR state must never mark the PR settled.
    const localStates = await collectFactoryLocalPrStates(
      { host: "github.com", owner: "northwind-labs", name: "fixture" },
      [{ number: PR_NUMBER, headOid: head }],
      Date.now(),
      {
        linkedThreadKeys: () => new Set([`codex:${UNRELATED_THREAD_ID}`]),
        readOverlays: async () => ({ [UNRELATED_THREAD_ID]: {} }),
        isArchived: () => false,
        hasActiveTurn: () => false,
        liveReviews: () => [],
        iterateThreadReviews: () => [adHocOpinion, partialReview, failedReview],
      },
    );
    expect(localStates.get(PR_NUMBER)?.managedReview).toBeUndefined();
    expect(localStates.get(PR_NUMBER)?.reviewCoverage).toBeUndefined();

    // resolveFactoryPrReviewCoverage separates adHocOpinions and partialReviews cleanly.
    const coverage = await resolveFactoryPrReviewCoverage({
      repository: REPO,
      prNumber: PR_NUMBER,
      currentHeadSha: head,
      reviews: [adHocOpinion, partialReview, failedReview],
    });
    expect(coverage.coversCurrentHead).toBe(false);
    expect(coverage.settledReviews).toEqual([]);
    expect(coverage.adHocOpinions).toEqual([
      expect.objectContaining({ id: "ad-hoc-1", evidenceKind: "ad_hoc_opinion" }),
    ]);
    expect(coverage.partialReviews).toHaveLength(2);
    expect(coverage.partialReviews.map((entry) => entry.id)).toEqual(["partial-1", "failed-1"]);
  });

  it("routes ownerless contributor PRs in review_factory_pr to private review-only without touching implementation threads, repairs, or GitHub mutations", async () => {
    const head = "c".repeat(40);
    const base = "b".repeat(40);
    const project: FactoryProjectOption = {
      key: "directory:/synthetic/fixture",
      label: "Fixture",
      path: "/synthetic/fixture",
      origin: { owner: "northwind-labs", repository: "fixture" },
      repositoryKey: `github.com/${REPO}`,
    };

    const makeProjection = (firstParty: boolean, hasThread: boolean): FactoryProjectProjection => ({
      projectKey: project.key,
      repository: { host: "github.com", id: "repo-1", owner: "northwind-labs", name: "fixture" },
      authority: { source: "local_owner_github", observedAt: 1_790_000_000_000 },
      inventory: "observed",
      pullRequests: [
        {
          number: PR_NUMBER,
          title: "External contributor PR",
          url: PR_URL,
          lifecycle: "open",
          draft: false,
          firstParty,
          revision: firstParty ? { headOid: head, baseOid: base } : undefined,
          localState: hasThread
            ? {
                threads: [{
                  threadRef: `pwragent://thread/${UNRELATED_THREAD_ID}?backend=codex`,
                  running: false,
                  snoozed: false,
                  settled: false,
                }],
                agentRunning: false,
                snoozed: false,
                settled: false,
              }
            : undefined,
        },
      ],
      truncated: false,
    });

    const dispatchFollowUp = vi.fn();
    const mergePullRequest = vi.fn();
    const startOwningThreadReview = vi.fn();
    const privateRecord: FactoryPrivatePrReviewRecord = {
      id: "attempt-1",
      projectKey: project.key,
      repository: REPO,
      prNumber: PR_NUMBER,
      prUrl: PR_URL,
      headOid: head,
      baseOid: base,
      mergeBaseOid: base,
      isFork: true,
      runtimeId: "owner-1",
      reviewerThreadId: REVIEWER_THREAD_ID,
      turnId: "turn-1",
      findingCount: 0,
      createdAt: 100,
      updatedAt: 100,
    };
    const startPrivatePrReview = vi.fn(async () => ({
      status: "started" as const,
      record: privateRecord,
    }));

    let currentProjection = makeProjection(false, false);
    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [project],
      readProject: async () => currentProjection,
      readFocus: () => ({
        focus: { view: "factory", factory: { mode: "board", repository: REPO, focusedPr: { number: PR_NUMBER } } },
        receivedAt: Date.now(),
      }),
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: base, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      resolveDecisionAuthority: async () => undefined,
      invokeFactoryAssessment: async () => ({}),
      dispatchFollowUp,
      mergePullRequest,
      startOwningThreadReview,
      startPrivatePrReview,
      readThreadReviewsForPr: () => [
        makeThreadReview({ id: "explicit-1", headCommit: head, origin: "explicit", status: "handled" }),
      ],
      readPrivatePrReviewsForPr: () => [{ ...privateRecord, result: "clear", findingCount: 0 }],
    });

    // 1. Ownerless external contributor PR routes to private review-only automatically.
    const forkResponse = await handler({
      operation: "review_factory_pr",
      context: { caller: { backend: "codex", threadId: "operator-director" } },
      args: { repository: REPO, prNumber: PR_NUMBER, expectedHeadSha: head },
    });
    expect(forkResponse.ok).toBe(true);
    if (forkResponse.ok) {
      expect(forkResponse.data).toMatchObject({
        reviewMode: "private_review_only",
        evidenceKind: "managed_review",
        privateOnly: true,
        repairsEnabled: false,
        githubMutation: "none",
        isFork: true,
        reviewStarted: true,
        headSha: head,
      });
    }
    expect(startPrivatePrReview).toHaveBeenCalledTimes(1);
    expect(startOwningThreadReview).not.toHaveBeenCalled();
    expect(dispatchFollowUp).not.toHaveBeenCalled();
    expect(mergePullRequest).not.toHaveBeenCalled();

    // 2. read_factory_pr_evidence distinguishes adHocOpinions from settled private managed reviews.
    const evidence = await handler({
      operation: "read_factory_pr_evidence",
      context: { caller: { backend: "codex", threadId: "operator-director" } },
      args: { repository: REPO, prNumber: PR_NUMBER },
    });
    expect(evidence.ok).toBe(true);
    if (evidence.ok) {
      const data = evidence.data as {
        reviews: {
          coversCurrentHead: boolean;
          adHocOpinions?: unknown[];
          privateReviews?: unknown[];
          settledReviews: Array<{ scope?: string; evidenceKind?: string }>;
        };
      };
      expect(data.reviews.adHocOpinions).toHaveLength(1);
      expect(data.reviews.privateReviews).toHaveLength(1);
      expect(data.reviews.settledReviews).toEqual([
        expect.objectContaining({ scope: "private_review_only", evidenceKind: "managed_review" }),
      ]);
    }

    // 3. Refuses privateReviewOnly=true when the PR already has an owning thread.
    currentProjection = makeProjection(true, true);
    const ownedConflict = await handler({
      operation: "review_factory_pr",
      context: { caller: { backend: "codex", threadId: "operator-director" } },
      args: { repository: REPO, prNumber: PR_NUMBER, privateReviewOnly: true },
    });
    expect(ownedConflict).toEqual({
      ok: false,
      error: expect.objectContaining({ code: "policy_blocked" }),
    });

    // 4. First-party unattached PR without privateReviewOnly still refuses with not_found (PR #5323).
    currentProjection = makeProjection(true, false);
    const unattachedFirstParty = await handler({
      operation: "review_factory_pr",
      context: { caller: { backend: "codex", threadId: "operator-director" } },
      args: { repository: REPO, prNumber: PR_NUMBER },
    });
    expect(unattachedFirstParty).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: "not_found",
        message: expect.stringContaining("attach_thread_pull_request"),
      }),
    });

    // 5. Private review service directly refuses if an owning thread already exists.
    const hOwned = await createSyntheticForkFixture({ hasOwningThread: true });
    await expect(hOwned.service.start({
      projectKey: hOwned.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: hOwned.headOid,
    })).rejects.toThrow("already has an owning PwrAgent thread");
    expect(hOwned.client.startTurnCallCount).toBe(0);
    expect(hOwned.client.lastStartThreadParams).toBeUndefined();
  });

  it("enforces review model/effort floor, preserves role and minimum on authorized fallback, holds without silent Sol substitution, and rejects runtime downgrades", async () => {
    // Pure floor contract: never low; Codex minimum gpt-6.2-sol high.
    expect(validatePrivatePrReviewModelFloor({ backend: "codex", model: "gpt-6.3-astra", reasoningEffort: "high" })).toEqual({ ok: true });
    expect(validatePrivatePrReviewModelFloor({ backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "high" })).toEqual({ ok: true });
    expect(validatePrivatePrReviewModelFloor({ backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "xhigh" })).toEqual({ ok: true });
    expect(validatePrivatePrReviewModelFloor({ backend: "codex", model: "gpt-6.1-terra", reasoningEffort: "low" }).ok).toBe(false);
    expect(validatePrivatePrReviewModelFloor({ backend: "codex", model: "gpt-6.1-terra", reasoningEffort: "high" }).ok).toBe(false);
    expect(validatePrivatePrReviewModelFloor({ backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "low" }).ok).toBe(false);
    expect(validatePrivatePrReviewModelFloor({ backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "medium" }).ok).toBe(false);
    expect(validatePrivatePrReviewModelFloor({ backend: "codex", model: "gpt-6.3-astra", reasoningEffort: "low" }).ok).toBe(false);
    expect(validatePrivatePrReviewModelFloor({ backend: "codex", model: "gpt-5.6-sol", reasoningEffort: "high" }).ok).toBe(false);
    expect(validatePrivatePrReviewModelFloor({ backend: "claude", model: "claude-opus-5-6", reasoningEffort: "low" }).ok).toBe(false);

    // 1. Primary gpt-6.3-astra high unavailable, gpt-6.2-sol IS in Codex catalog,
    //    but NOT authorized as fallback -> HOLD with reason; NEVER silently substitute Sol.
    const h = await createSyntheticForkFixture({
      backends: () => [
        makeCodexBackendSummary({
          models: [
            {
              id: "gpt-6.1-terra",
              label: "GPT-6.1-Terra",
              current: true,
              supportsReasoning: true,
              defaultReasoningEffort: "low",
              reasoningEfforts: ["low", "medium", "high"],
            },
            {
              id: "gpt-6.2-sol",
              label: "GPT-6.2-Sol",
              supportsReasoning: true,
              defaultReasoningEffort: "high",
              reasoningEfforts: ["low", "medium", "high", "xhigh"],
            },
          ],
        }),
      ],
    });
    const heldNoFallback = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(heldNoFallback.status).toBe("held");
    if (heldNoFallback.status === "held") {
      expect(heldNoFallback.reason).toContain("without silent substitution");
      expect(heldNoFallback.modelEvidence.selectionSource).toBe("held");
      expect(heldNoFallback.modelEvidence.skipped?.[0]).toMatchObject({
        source: "review",
        model: "gpt-6.3-astra",
      });
    }
    expect(h.client.startTurnCallCount).toBe(0);
    expect(h.client.lastStartThreadParams).toBeUndefined();

    // 2. Downgraded configured routes (Terra Low, Astra Low, Sol Medium, mismatched account) -> HOLD.
    h.setBackends(() => [makeCodexBackendSummary()]);
    for (const badSetup of [
      { reviewModel: "gpt-6.1-terra", reviewEffort: "low" },
      { reviewModel: "gpt-6.1-terra", reviewEffort: "high" },
      { reviewModel: "gpt-6.3-astra", reviewEffort: "low" },
      { reviewModel: "gpt-6.2-sol", reviewEffort: "medium" },
      { reviewModel: "gpt-6.3-astra", reviewEffort: "high", reviewAccountRef: "different-account-ref" },
      { reviewModel: undefined },
    ]) {
      h.setSetup(badSetup);
      const held = await h.service.start({
        projectKey: h.projectKey,
        repository: REPO,
        prNumber: PR_NUMBER,
        expectedHeadSha: h.headOid,
      });
      expect(held.status, JSON.stringify(badSetup)).toBe("held");
    }
    expect(h.client.startTurnCallCount).toBe(0);
    expect(h.client.lastStartThreadParams).toBeUndefined();

    // 3. Primary Astra High unavailable + downgraded fallback (Terra High or Sol Low) -> HOLD.
    h.setBackends(() => [
      makeCodexBackendSummary({
        models: [
          {
            id: "gpt-6.1-terra",
            label: "GPT-6.1-Terra",
            current: true,
            supportsReasoning: true,
            defaultReasoningEffort: "low",
            reasoningEfforts: ["low", "medium", "high"],
          },
          {
            id: "gpt-6.2-sol",
            label: "GPT-6.2-Sol",
            supportsReasoning: true,
            defaultReasoningEffort: "high",
            reasoningEfforts: ["low", "medium", "high", "xhigh"],
          },
        ],
      }),
    ]);
    h.setSetup({
      reviewModel: "gpt-6.3-astra",
      reviewEffort: "high",
      fallbackModel: "gpt-6.2-sol",
      fallbackEffort: "low",
    });
    const heldDowngradedFallback = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(heldDowngradedFallback.status).toBe("held");
    expect(h.client.startTurnCallCount).toBe(0);
    expect(h.client.lastStartThreadParams).toBeUndefined();

    // 4. Primary Astra High unavailable + authorized fallback Sol (omitted effort inherits role's high) -> SUCCEEDS!
    h.setSetup({
      reviewModel: "gpt-6.3-astra",
      reviewEffort: "high",
      fallbackModel: "gpt-6.2-sol",
      fallbackEffort: undefined,
    });
    const fallbackStart = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(fallbackStart.status).toBe("started");
    if (fallbackStart.status !== "started") return;
    expect(fallbackStart.record.modelEvidence).toMatchObject({
      role: "review",
      slot: "fallback",
      selectionSource: "project_review_fallback",
      requestedModel: "gpt-6.2-sol",
      requestedEffort: "high",
    });
    expect(h.client.lastStartTurnParams).toMatchObject({
      model: "gpt-6.2-sol",
      reasoningEffort: "high",
    });

    // 5. Simulate silent runtime provider downgrade to Terra Low on turn completion ->
    //    fails closed to inconclusive (never settled), recording requested vs actual mismatch!
    await h.finishTurn(fallbackStart.record.turnId!, CLEAR_OUTPUT, "turn/completed", {
      model: "gpt-6.1-terra",
      effort: "low",
    });
    const downgradedRecord = h.store.read(fallbackStart.record.id);
    expect(downgradedRecord?.result).toBe("inconclusive");
    expect(downgradedRecord?.findingCount).toBe(0);
    expect(downgradedRecord?.modelEvidence).toMatchObject({
      requestedModel: "gpt-6.2-sol",
      requestedEffort: "high",
      actualModel: "gpt-6.1-terra",
      actualEffort: "low",
    });
    const coverageAfterDowngrade = await resolveFactoryPrReviewCoverage({
      repository: REPO,
      prNumber: PR_NUMBER,
      currentHeadSha: h.headOid,
      reviews: [],
      privateReviews: h.service.listForPr(REPO, PR_NUMBER),
    });
    expect(coverageAfterDowngrade.coversCurrentHead).toBe(false);

    // 6. Ordered project rule group skips downgraded/unauthorized members and picks first authorized eligible member.
    const now = Date.now();
    h.setBackends(() => [makeCodexBackendSummary()]);
    h.setSetup({
      reviewModel: "gpt-6.3-astra",
      reviewEffort: "high",
      fallbackModel: undefined,
    });
    h.setRules(() => [
      {
        id: "review-group-rule",
        version: 1,
        priority: 100,
        enabled: true,
        factory: { startsAt: now - 60_000, expiresAt: now + 60_000 },
        match: { projectKey: h.projectKey, role: "review", stepKind: "review" },
        set: {},
        group: [
          { backend: "codex", model: "gpt-6.1-terra", reasoningEffort: "low" },
          { backend: "codex", model: "gpt-6.2-sol", reasoningEffort: "high" },
          { backend: "codex", model: "gpt-6.3-astra", reasoningEffort: "high" },
        ],
      },
    ]);
    const ruleStart = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(ruleStart.status).toBe("started");
    if (ruleStart.status !== "started") return;
    expect(ruleStart.record.modelEvidence).toMatchObject({
      role: "review",
      slot: "review",
      selectionSource: "project_review_rule",
      ruleId: "review-group-rule",
      chosenIndex: 2,
      requestedModel: "gpt-6.3-astra",
      requestedEffort: "high",
    });
    expect(ruleStart.record.modelEvidence?.skipped).toHaveLength(2);
    await h.finishTurn(ruleStart.record.turnId!, CLEAR_OUTPUT);

    // 7. Selection drift in beforeTurn (account/model changes between selection and dispatch) -> HOLD!
    const nextHead = await h.pushNewForkCommit("export const value = 55;\n", "drift check");
    h.setLiveHead(nextHead);
    h.setRules(() => []);
    let reads = 0;
    h.setBackends(() => {
      reads += 1;
      return [
        makeCodexBackendSummary({
          account: reads === 1 ? CODEX_ACCOUNT : { type: "chatgpt", accountId: "acct_other", planType: "pro" },
        }),
      ];
    });
    const driftHeld = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: nextHead,
    });
    expect(driftHeld.status).toBe("held");
  });

  it("holds managed coverage as inconclusive when provider actual metadata is missing, partial, or substituted above floor", async () => {
    const h = await createSyntheticForkFixture();

    const unverifiedCases: Array<{
      name: string;
      reported: { model?: string; effort?: string };
      rerouteToModel?: string;
      expectedActualModel?: string;
      expectedActualEffort?: string;
    }> = [
      {
        name: "missing both model and effort (must never backfill from requested pin)",
        reported: {},
        expectedActualModel: undefined,
        expectedActualEffort: undefined,
      },
      {
        name: "partial metadata: model only without observed effort",
        reported: { model: "gpt-6.3-astra" },
        expectedActualModel: "gpt-6.3-astra",
        expectedActualEffort: undefined,
      },
      {
        name: "partial metadata: effort only without observed model",
        reported: { effort: "high" },
        expectedActualModel: undefined,
        expectedActualEffort: "high",
      },
      {
        name: "unauthorized substitution above general floor (gpt-6.2-sol high when gpt-6.3-astra high authorized)",
        reported: { model: "gpt-6.2-sol", effort: "high" },
        expectedActualModel: "gpt-6.2-sol",
        expectedActualEffort: "high",
      },
      {
        name: "mid-turn turn/modelRerouted substitution above general floor",
        reported: { effort: "high" },
        rerouteToModel: "gpt-6.2-sol",
        expectedActualModel: "gpt-6.2-sol",
        expectedActualEffort: "high",
      },
      {
        name: "unauthorized effort drift above general floor (xhigh when high authorized)",
        reported: { model: "gpt-6.3-astra", effort: "xhigh" },
        expectedActualModel: "gpt-6.3-astra",
        expectedActualEffort: "xhigh",
      },
    ];

    for (const testCase of unverifiedCases) {
      const started = await h.service.start({
        projectKey: h.projectKey,
        repository: REPO,
        prNumber: PR_NUMBER,
        expectedHeadSha: h.headOid,
      });
      expect(started.status, testCase.name).toBe("started");
      if (started.status !== "started") continue;

      if (testCase.rerouteToModel) {
        await h.client.emit({
          method: "turn/modelRerouted",
          params: {
            threadId: REVIEWER_THREAD_ID,
            turnId: started.record.turnId!,
            fromModel: "gpt-6.3-astra",
            toModel: testCase.rerouteToModel,
            reason: "capacity_fallback",
          },
        });
      }

      await h.finishTurn(started.record.turnId!, CLEAR_OUTPUT, "turn/completed", testCase.reported);

      const recorded = h.store.read(started.record.id);
      expect(recorded?.result, testCase.name).toBe("inconclusive");
      expect(recorded?.findingCount, testCase.name).toBe(0);
      expect(recorded?.modelEvidence?.requestedModel, testCase.name).toBe("gpt-6.3-astra");
      expect(recorded?.modelEvidence?.requestedEffort, testCase.name).toBe("high");
      expect(recorded?.modelEvidence?.actualModel, testCase.name).toBe(testCase.expectedActualModel);
      expect(recorded?.modelEvidence?.actualEffort, testCase.name).toBe(testCase.expectedActualEffort);

      const coverage = await resolveFactoryPrReviewCoverage({
        repository: REPO,
        prNumber: PR_NUMBER,
        currentHeadSha: h.headOid,
        reviews: [],
        privateReviews: h.service.listForPr(REPO, PR_NUMBER),
      });
      expect(coverage.coversCurrentHead, testCase.name).toBe(false);
      expect(coverage.settledReviews, testCase.name).toEqual([]);
      expect(coverage.partialReviews, testCase.name).toHaveLength(1);
    }

    // Once the provider reports observed model + effort matching the authorized
    // dispatch target, the exact same head settles cleanly as managed coverage.
    const verified = await h.service.start({
      projectKey: h.projectKey,
      repository: REPO,
      prNumber: PR_NUMBER,
      expectedHeadSha: h.headOid,
    });
    expect(verified.status).toBe("started");
    if (verified.status !== "started") return;

    await h.finishTurn(verified.record.turnId!, CLEAR_OUTPUT, "turn/completed", {
      model: "gpt-6.3-astra",
      effort: "high",
    });

    const settled = h.store.read(verified.record.id);
    expect(settled?.result).toBe("clear");
    expect(settled?.modelEvidence).toMatchObject({
      requestedModel: "gpt-6.3-astra",
      requestedEffort: "high",
      actualModel: "gpt-6.3-astra",
      actualEffort: "high",
    });
    const finalCoverage = await resolveFactoryPrReviewCoverage({
      repository: REPO,
      prNumber: PR_NUMBER,
      currentHeadSha: h.headOid,
      reviews: [],
      privateReviews: h.service.listForPr(REPO, PR_NUMBER),
    });
    expect(finalCoverage.coversCurrentHead).toBe(true);
  });

  it("supports explicit privateReviewOnly and ownerless fork lookup when projection.pr is absent or stale", async () => {
    const h = await createSyntheticForkFixture();
    const project: FactoryProjectOption = {
      key: h.projectKey,
      label: "Fixture",
      path: h.localProject,
      origin: { owner: "northwind-labs", repository: "fixture" },
      repositoryKey: `github.com/${REPO}`,
    };

    const makeHandler = (projection: FactoryProjectProjection) => createFactoryAgentToolsHandler({
      listProjects: async () => [project],
      readProject: async () => projection,
      readFocus: () => undefined,
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: h.baseOid, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      resolveDecisionAuthority: async () => undefined,
      invokeFactoryAssessment: async () => ({}),
      dispatchFollowUp: vi.fn(),
      mergePullRequest: vi.fn(),
      startPrivatePrReview: (params) => h.service.start(params),
      readPrivatePrReviewsForPr: ({ repository, prNumber }) => h.service.listForPr(repository, prNumber),
      readThreadReviewsForPr: () => [],
      readLivePrSnapshot: () => h.readLivePrSnapshot(),
    });

    // Case 1: projection.pr is completely absent (no Factory checks, zero linked threads),
    // while live GitHub verifies an external contributor fork PR.
    const absentProjection: FactoryProjectProjection = {
      projectKey: project.key,
      repository: { host: "github.com", id: "repo-1", owner: "northwind-labs", name: "fixture" },
      authority: { source: "local_owner_github", observedAt: 1_790_000_000_000 },
      inventory: "observed",
      pullRequests: [],
      truncated: false,
    };
    const absentHandler = makeHandler(absentProjection);

    const inspected = await absentHandler({
      operation: "read_factory_pr_evidence",
      context: { caller: { backend: "codex", threadId: "operator-director" } },
      args: { repository: REPO, prNumber: PR_NUMBER },
    });
    expect(inspected.ok).toBe(true);
    if (inspected.ok) {
      expect((inspected.data as { pullRequest: { firstParty?: boolean; headSha?: string } }).pullRequest).toMatchObject({
        firstParty: false,
        headSha: h.headOid,
      });
    }

    const explicitReview = await absentHandler({
      operation: "review_factory_pr",
      context: { caller: { backend: "codex", threadId: "operator-director" } },
      args: {
        repository: REPO,
        prNumber: PR_NUMBER,
        expectedHeadSha: h.headOid,
        privateReviewOnly: true,
      },
    });
    expect(explicitReview.ok).toBe(true);
    if (!explicitReview.ok) return;
    expect(explicitReview.data).toMatchObject({
      intent: "private_pr_review",
      role: "review",
      reviewMode: "private_review_only",
      privateOnly: true,
      isFork: true,
      firstParty: false,
      headSha: h.headOid,
      baseSha: h.baseOid,
      reviewStarted: true,
    });
    const firstTurnId = (explicitReview.data as { turnId: string }).turnId;
    await h.finishTurn(firstTurnId, CLEAR_OUTPUT, "turn/completed", {
      model: "gpt-6.3-astra",
      effort: "high",
    });

    // Case 2: projection.pr has stale firstParty: true AND a stale old revision.headOid,
    // zero linked threads, no Factory checks, while live GitHub moved to nextHead ->
    // explicit privateReviewOnly checks expectedHeadSha against the live head (not the stale cache).
    const nextHead = await h.pushNewForkCommit("export const value = 99;\n", "fork head v2");
    h.setLiveHead(nextHead);
    const staleProjection: FactoryProjectProjection = {
      ...absentProjection,
      pullRequests: [
        {
          number: PR_NUMBER,
          title: "External contributor fix",
          url: PR_URL,
          lifecycle: "open",
          draft: false,
          firstParty: true,
          revision: { headOid: h.headOid, baseOid: h.baseOid },
        },
      ],
    };
    const staleHandler = makeHandler(staleProjection);
    const staleReview = await staleHandler({
      operation: "review_factory_pr",
      context: { caller: { backend: "codex", threadId: "operator-director" } },
      args: {
        repository: REPO,
        prNumber: PR_NUMBER,
        expectedHeadSha: nextHead,
        privateReviewOnly: true,
      },
    });
    expect(staleReview.ok).toBe(true);
    if (!staleReview.ok) return;
    expect(staleReview.data).toMatchObject({
      intent: "private_pr_review",
      role: "review",
      reviewMode: "private_review_only",
      isFork: true,
      firstParty: false,
      headSha: nextHead,
      reviewStarted: true,
    });
    await h.finishTurn((staleReview.data as { turnId: string }).turnId, CLEAR_OUTPUT, "turn/completed", {
      model: "gpt-6.3-astra",
      effort: "high",
    });
  });

  it("never attaches review attribution or coverage to generic prepare_factory_pr follow-ups", async () => {
    const head = "d".repeat(40);
    const base = "e".repeat(40);
    const project: FactoryProjectOption = {
      key: "directory:/synthetic/fixture",
      label: "Fixture",
      path: "/synthetic/fixture",
      origin: { owner: "northwind-labs", repository: "fixture" },
      repositoryKey: `github.com/${REPO}`,
    };
    const projection: FactoryProjectProjection = {
      projectKey: project.key,
      repository: { host: "github.com", id: "repo-1", owner: "northwind-labs", name: "fixture" },
      authority: { source: "local_owner_github", observedAt: 1_790_000_000_000 },
      inventory: "observed",
      pullRequests: [
        {
          number: PR_NUMBER,
          title: "External contributor PR",
          url: PR_URL,
          lifecycle: "open",
          draft: false,
          firstParty: false,
        },
      ],
      truncated: false,
    };
    const privateReviews: FactoryPrivatePrReviewRecord[] = [];
    const startPrivatePrReview = vi.fn();
    const dispatchFollowUp = vi.fn(async () => ({
      mode: "new_worktree" as const,
      threadRef: "pwragent://thread/followup-thread?backend=codex",
      backend: "codex" as const,
      threadId: "followup-thread",
      turnId: "followup-turn-1",
    }));

    const handler = createFactoryAgentToolsHandler({
      listProjects: async () => [project],
      readProject: async () => projection,
      readFocus: () => ({
        focus: { view: "factory", factory: { mode: "board", repository: REPO, focusedPr: { number: PR_NUMBER, headSha: head } } },
        receivedAt: Date.now(),
      }),
      sendUiCommand: async () => undefined,
      readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: base, found: true }),
      readGuards: async () => ({ handsOff: false, mergeHeld: false, forgeAutomationPaused: false }),
      resolveDecisionAuthority: async () => undefined,
      invokeFactoryAssessment: async () => ({}),
      dispatchFollowUp,
      mergePullRequest: vi.fn(),
      startPrivatePrReview,
      readPrivatePrReviewsForPr: () => privateReviews,
      readThreadReviewsForPr: () => [],
      readLivePrSnapshot: async () => ({
        title: "External contributor PR",
        lifecycle: "open",
        draft: false,
        isCrossRepository: true,
        firstParty: false,
        headOid: head,
        baseOid: base,
        checksPassedAtHead: true,
        mergeableState: "clean",
        humanApprovals: [],
        reviewComments: [],
        changedFiles: ["contributor.ts"],
        additions: 1,
        deletions: 0,
        fileCount: 1,
      }),
    });

    const prepared = await handler({
      operation: "prepare_factory_pr",
      context: { caller: { backend: "codex", threadId: "operator-director" } },
      args: {
        repository: REPO,
        prNumber: PR_NUMBER,
        instructions: "Please review this external contributor PR privately.",
        createIsolatedWorktree: true,
      },
    });
    expect(prepared.ok).toBe(true);
    if (prepared.ok) {
      expect(prepared.data).toMatchObject({
        dispatched: true,
        intent: "follow_up",
        reviewAttributed: false,
      });
    }
    expect(startPrivatePrReview).not.toHaveBeenCalled();
    expect(privateReviews).toHaveLength(0);

    const evidence = await handler({
      operation: "read_factory_pr_evidence",
      context: { caller: { backend: "codex", threadId: "operator-director" } },
      args: { repository: REPO, prNumber: PR_NUMBER },
    });
    expect(evidence.ok).toBe(true);
    if (evidence.ok) {
      const data = evidence.data as {
        reviews: {
          coversCurrentHead: boolean;
          settledReviews: unknown[];
          privateReviews?: unknown[];
        };
      };
      expect(data.reviews.coversCurrentHead).toBe(false);
      expect(data.reviews.settledReviews).toEqual([]);
      expect(data.reviews.privateReviews).toBeUndefined();
    }
  });

  it("satisfies independent coverage oracle across arbitrary mixes of heads, ad hoc opinions, partial results, and private reviews", async () => {
    const heads = ["1".repeat(40), "2".repeat(40), "3".repeat(40)] as const;

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...heads),
        fc.array(
          fc.record({
            head: fc.constantFrom(...heads),
            kind: fc.constantFrom("ad_hoc", "partial_handled", "could_not_run", "managed_handled", "managed_open"),
            createdAt: fc.integer({ min: 1, max: 1000 }),
          }),
          { maxLength: 6 },
        ),
        fc.array(
          fc.record({
            head: fc.constantFrom(...heads),
            result: fc.constantFrom("clear", "findings", "inconclusive", "failed", "cancelled", "refused"),
            updatedAt: fc.integer({ min: 1, max: 1000 }),
          }),
          { maxLength: 6 },
        ),
        async (currentHead, threadSpecs, privateSpecs) => {
          const reviews: ThreadReview[] = threadSpecs.map((spec, index) => {
            if (spec.kind === "ad_hoc") {
              return makeThreadReview({
                id: `tr-${index}`,
                headCommit: spec.head,
                origin: "explicit",
                status: "handled",
                createdAt: spec.createdAt,
              });
            }
            if (spec.kind === "partial_handled") {
              return makeThreadReview({
                id: `tr-${index}`,
                headCommit: spec.head,
                origin: "automatic",
                status: "handled",
                title: "Partial review · 1 finding",
                createdAt: spec.createdAt,
              });
            }
            if (spec.kind === "could_not_run") {
              return makeThreadReview({
                id: `tr-${index}`,
                headCommit: spec.head,
                origin: "automatic",
                status: "handled",
                title: "Review failed",
                couldNotRun: { reason: "missing_context", explanation: "unavailable" },
                createdAt: spec.createdAt,
              });
            }
            if (spec.kind === "managed_open") {
              return makeThreadReview({
                id: `tr-${index}`,
                headCommit: spec.head,
                origin: "automatic",
                status: "open",
                items: [{
                  id: `item-${index}`,
                  title: "Open blocker",
                  body: "Fix me",
                  status: "open",
                  createdAt: spec.createdAt,
                  updatedAt: spec.createdAt,
                }],
                createdAt: spec.createdAt,
              });
            }
            return makeThreadReview({
              id: `tr-${index}`,
              headCommit: spec.head,
              origin: "automatic",
              status: "handled",
              createdAt: spec.createdAt,
            });
          });

          const privateReviews: FactoryPrivatePrReviewRecord[] = privateSpecs.map((spec, index) => ({
            id: `pr-${index}`,
            projectKey: "directory:/synthetic/fixture",
            repository: REPO,
            prNumber: PR_NUMBER,
            prUrl: PR_URL,
            headOid: spec.head,
            baseOid: "0".repeat(39) + "a",
            mergeBaseOid: "0".repeat(39) + "a",
            isFork: true,
            runtimeId: "owner-1",
            result: spec.result,
            findingCount: spec.result === "findings" ? 1 : 0,
            createdAt: spec.updatedAt,
            updatedAt: spec.updatedAt,
          }));

          const resolved = await resolveFactoryPrReviewCoverage({
            repository: REPO,
            prNumber: PR_NUMBER,
            currentHeadSha: currentHead,
            reviews,
            privateReviews,
          });

          // Independent oracle invariants:
          // 1. Ad hoc opinions and partial/invalid reviews NEVER appear in settledReviews.
          for (const settled of resolved.settledReviews) {
            expect(settled.evidenceKind).toBe("managed_review");
          }
          expect(resolved.adHocOpinions.length).toBe(threadSpecs.filter((s) => s.kind === "ad_hoc").length);

          // 2. Exact-head managed evidence check:
          const hasManagedOpenAtHead = threadSpecs.some((s) => s.kind === "managed_open" && s.head === currentHead);
          const hasManagedClearAtHead = threadSpecs.some((s) => s.kind === "managed_handled" && s.head === currentHead);
          const privateEval = evaluatePrivatePrReviewCoverage(privateReviews, currentHead);
          const newestThreadManaged = threadSpecs
            .filter((s) => s.kind === "managed_handled" || s.kind === "managed_open")
            .sort((a, b) => b.createdAt - a.createdAt)[0];
          const newestThreadIsOpenOnOlderHead = !hasManagedClearAtHead
            && newestThreadManaged?.kind === "managed_open";

          const hasOpenBlocker = hasManagedOpenAtHead
            || privateEval.openFindings > 0
            || newestThreadIsOpenOnOlderHead;
          const expectedCovered = !hasOpenBlocker && (hasManagedClearAtHead || privateEval.coversExactHead);

          expect(resolved.coversCurrentHead).toBe(expectedCovered);
        },
      ),
      { numRuns: 5 },
    );
  });
});
