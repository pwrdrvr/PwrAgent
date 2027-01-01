import { execFileSync } from "node:child_process";
import { FACTORY_PR_LATE_SKILLS, normalizeFactoryPrLateSteps } from "@pwragent/shared/factory-workflow";
import { setProviderAutomationPoliciesResolver } from "../settings/provider-automation-policy-service";
import { setDesktopOverlayStoreForTests, resetDesktopOverlayStoreForTests } from "../storage/desktop-overlay-store";
import { SqliteThreadReviewStorage } from "../storage/thread-review-storage-sqlite";
import { ThreadReviewService } from "../thread-reviews/thread-review-service";
import * as runtime from "../thread-reviews/thread-review-runtime";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { parseTurnRoutingRule } from "@pwragent/shared/turn-routing";
import { TurnRoutingStore } from "../storage/turn-routing-storage";
import { TurnRoutingService } from "../turn-routing";
import { FactoryDispatchRefused } from "../app-server/factory-turn-pin";
import { createDesktopBackendRegistry } from "../app-server/backend-registry-wiring";
import type { FactoryLaunchInput, FactoryLaunchReservation } from "../factory-automatic-scheduler";
import type { FactoryLaunchSpend } from "../factory/factory-launch-review-ports";
import { createOwnerFactoryLaunchReview, inspectLaunchReview, verifyLaunchSignatures } from "../factory/factory-launch-review-runtime";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { getReviewAutoFixArming } from "../thread-reviews/review-auto-fix";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { MockBackendClient } from "./helpers/backend-registry-fixture";
import { checkout } from "./helpers/factory-launch-checkout";
import { createTempStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

it("runs a real managed child on the pinned branch and charges only the existing owner admission budget", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { dbPath, tempDir } = createTempStateDb("factory-launch-review-");
  const db = StateDb.open(dbPath);
  const overlayStore = new SqliteOverlayStore(db);
  const { cwd, headOid, baseOid } = checkout(tempDir);
  const thread = { backend: "codex" as const, threadId: "implementer" };
  const model = "gpt-5.5";
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/start", "turn/start", "review/start", "thread/resume"] },
    models: [{ id: model, label: "GPT-5.5", current: true, supportsReasoning: true,
      availableAccessPrograms: { cyber: ["standard", "daybreakBlue"], daybreakAvailability: "available" } }],
    threads: [{ id: thread.threadId, source: thread.backend, title: "Test", titleSource: "explicit",
      linkedDirectories: [{ id: cwd, kind: "local", label: "Repo", path: cwd }] }],
    startThreadResult: { threadId: "independent" },
  });
  const registry = createDesktopBackendRegistry({
    codexClient, overlayStore, pdfToolMcpServer: null, threadTitleGenerationService: null,
  });
  const launch = { claimId: "claim", headOid, baseOid, investigationTurnId: "investigation", authorize: vi.fn(async () => {}) };
  const request = {
    ...thread, cwd, model, reviewBackend: thread.backend, runMode: "pwragent-sub-agent" as const, afterReview: "auto-fix" as const,
    target: { type: "baseBranch" as const, branch: baseOid },
  };
  try {
    await overlayStore.setThreadModelSettings({ ...thread, model, cyberAccessProgram: "daybreakBlue" });
    const { result, writes } = await measureSqliteWrites(async () => registry.startFactoryLaunchReview(request, launch));
    expect(result).toMatchObject({ ...thread, reviewThreadId: "independent" });
    expect(codexClient.lastStartThreadParams).toMatchObject({ cwd, model, ephemeral: true });
    // The review reads the same code as the thread's own Daybreak turns.
    expect(codexClient.lastStartTurnParams).toMatchObject({
      threadId: "independent", cwd, model, cyberAccessProgram: "daybreakBlue",
    });
    expect(JSON.stringify(codexClient.lastStartTurnParams?.input)).toContain(baseOid);
    expect(getReviewAutoFixArming().armedTurnIds(thread)).toEqual([]);
    expect(launch.authorize).toHaveBeenCalledTimes(3);
    expect(overlayStore.readAgentReviewBudget(thread)?.attempts).toHaveLength(1);
    expect(JSON.stringify(codexClient.lastStartTurnParams?.input)).toContain(headOid);
    expectSqliteWriteBudget({
      scenario: "factory-launch-managed-review",
      note: "Start one independent managed review, including the owner admission claim. No callback polling writes.",
      writes,
    });
    await codexClient.emit({
      method: "turn/completed",
      params: { threadId: "independent", turnId: result.turnId, turn: {
        id: result.turnId, status: "completed", output: [{ type: "text", text: JSON.stringify({
          findings: [], overall_correctness: "patch is correct", overall_explanation: "No blocking issues.",
        }) }],
      } },
    });
    overlayStore.recordAgentReviewRepair(thread, "repair");
    await expect(registry.startFactoryLaunchReview(request, { ...launch, investigationTurnId: "next" }))
      .rejects.toThrow(/after a review-fix/);
    expect(codexClient.startTurnCallCount).toBe(1);
  } finally {
    await registry.close();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
});

it("checks the whole signed range and rejects in-tree signer trust or an unsigned predecessor", async () => {
  const { tempDir } = createTempStateDb("factory-review-signed-");
  try {
    const { cwd, git, headOid, baseOid } = checkout(tempDir);
    const key = join(tempDir, "disposable");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    const signers = join(tempDir, "allowed");
    const trust = "fixture@example.invalid " + readFileSync(key + ".pub", "utf8");
    writeFileSync(signers, trust);
    git("config", "gpg.format", "ssh");
    git("config", "gpg.ssh.allowedSignersFile", signers);
    git("config", "user.signingKey", key);
    git("commit", "--allow-empty", "-S", "-m", "fix");
    const signed = git("rev-parse", "HEAD");
    const input = { worktreePath: cwd, headOid: signed, baseOid, branch: "topic" } as FactoryLaunchInput;
    expect(await inspectLaunchReview(input)).toBe(baseOid);
    await verifyLaunchSignatures(input, headOid, signed, [signed]);
    await expect(verifyLaunchSignatures(input, baseOid, signed, [headOid, signed])).rejects.toThrow(/trusted Git/);
    writeFileSync(join(cwd, "allowed"), trust);
    git("config", "gpg.ssh.allowedSignersFile", join(cwd, "allowed"));
    await expect(verifyLaunchSignatures(input, headOid, signed, [signed])).rejects.toThrow(/outside/);
  } finally {
    removeTempStateDbDir(tempDir);
  }
});

const thread = { backend: "codex" as const, threadId: "author" };
const model = "gpt-6.1-terra";
const reviewModel = "gpt-6.2-sol";

async function ownerFixture(investigate = false) {
  const { dbPath, tempDir } = createTempStateDb("factory-implementation-");
  const db = StateDb.open(dbPath);
  const overlayStore = new SqliteOverlayStore(db);
  const { cwd, headOid, baseOid, git } = checkout(tempDir);
  const reviews = new ThreadReviewService(new SqliteThreadReviewStorage(db));
  setDesktopOverlayStoreForTests(overlayStore);
  vi.spyOn(runtime, "getThreadReviewService").mockReturnValue(reviews);
  const models = [{ id: model, label: "Terra", current: true, supportsReasoning: true, reasoningEfforts: ["medium", "high"] },
    { id: reviewModel, label: "Sol", current: false, supportsReasoning: true, reasoningEfforts: ["medium", "high"] },
    { id: "alternative", label: "Alternative", current: false, supportsReasoning: true, reasoningEfforts: ["medium", "high"] }];
  const codexClient = new MockBackendClient({
    initializeResult: { methods: ["thread/start", "turn/start", "review/start", "thread/resume"] },
    models,
    threads: [{ id: thread.threadId, source: thread.backend, title: "Test", titleSource: "explicit",
      linkedDirectories: [{ id: cwd, kind: "local", label: "Repo", path: cwd }] }],
    startThreadResult: { threadId: "independent" },
    startTurnResults: investigate ? [{ threadId: thread.threadId, turnId: "audit" }]
      : [{ threadId: "independent", turnId: "review-turn" }, { threadId: thread.threadId, turnId: "fix" }],
  });
  const registry = createDesktopBackendRegistry({
    codexClient, overlayStore, pdfToolMcpServer: null, threadTitleGenerationService: null,
  });
  const providers = await registry.listBackends({ includeUnavailable: true });
  vi.spyOn(registry, "listBackends").mockResolvedValue({
    ...providers, backends: providers.backends.filter((b) => b.kind === "codex").map((b) => ({
      ...b, available: true, discoveryPending: false, account: { accountId: "fixture", planType: "test" },
      capabilities: { ...b.capabilities, startTurn: true, reviewRunner: true }, launchpadOptions: { models },
    })),
  });
  vi.spyOn(registry, "listSkills").mockResolvedValue({ data: [{ cwd, skills: FACTORY_PR_LATE_SKILLS.map((name) => ({ name })) }] });
  const spend = { reserveSpend: vi.fn<FactoryLaunchSpend["reserveSpend"]>(async () => async () => {}), maxTurnUsd: () => 0 };
  const routing = new TurnRoutingService(new TurnRoutingStore(db), undefined, async () => ({ models }), () => false);
  const owner = () => createOwnerFactoryLaunchReview(registry, tempDir, spend);
  const reservations: FactoryLaunchReservation[] = [];
  const input: FactoryLaunchInput = {
    ...thread, projectKey: "directory:" + cwd, ownerProjectKey: "directory:" + cwd,
    claimId: "branch-review", policyKey: "policy", planDigest: "plan", headOid, baseOid, branch: "topic", baseBranch: "main",
    worktreePath: cwd, authorize: vi.fn(async () => {
      if (registry.threadSettleBusy(thread)) throw new Error("Thread is busy");
    }),
    authorizeReserved: async (reservation) => {
      expect(registry.threadSettleBusy(thread)).toBe("running");
      expect(reservation.ownsReservation()).toBe(true);
      expect(reservation.turnId).toBe(reservation.kind === "review" ? "branch-review" : "pending:author");
      reservations.push(reservation);
    },
    resume: false, openPrAuthority: "ask",
    step: { kind: "review", id: "review", gate: "auto", label: "Review" },
    automation: { mode: "live", paused: false, excludedThreadRefs: [] as string[], spendUsd: 5, turnMaxUsd: 0,
      models: { review: reviewModel, repair: model, investigation: model }, mergeAuthority: "observe", repairAuthority: "ask" },
    item: {
      ...thread, key: "thread:codex:author", threadRef: "codex:author", projectKey: "directory:" + cwd, projectLabel: "Repo",
      title: "Test", worktreePath: cwd, branch: "topic", detached: false, baseBranch: "main", headOid, agentRunning: false,
      lastActivityAt: 0, workflowId: "pr-late", workflowName: "PR Late", prMode: "late", plan: [], badges: [],
      git: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1, baseTipCommit: baseOid },
      review: { status: "none", open: 0, rounds: 0 },
      disposition: { lane: "pre_pr", reasonRank: 1, pill: "Review", pillKind: "running", reasonLine: "Review", auto: true },
      run: {
        ...thread, workflowId: "pr-late", updatedAt: 0, resumedGates: [],
        done: [{ stepId: "investigate", turnId: "audit", headOid, baseOid, policyKey: "policy", at: 0 }],
      },
    },
  };
  const completeChild = async (finding: boolean) => codexClient.emit({
    method: "turn/completed",
    params: { threadId: "independent", turnId: "review-turn", turn: {
      id: "review-turn", status: "completed", output: [{ type: "text", text: JSON.stringify({
        findings: finding ? [{ title: "Missing case", body: "Cover this change", confidence_score: 1, priority: 1,
          code_location: { absolute_file_path: join(cwd, "test.txt"), line_range: { start: 1, end: 1 } } }] : [],
        overall_correctness: finding ? "patch is incorrect" : "inconclusive", overall_explanation: "Check",
      }) }],
    } },
  });
  async function close() {
    setProviderAutomationPoliciesResolver(undefined);
    await registry.close();
    resetDesktopOverlayStoreForTests();
    vi.restoreAllMocks();
    db.close();
    removeTempStateDbDir(tempDir);
    vi.unstubAllEnvs();
  }
  return { close, completeChild, registry, owner, routing, input, codexClient, reviews, overlayStore, cwd, git, tempDir, spend, reservations };
}

it("honors a saved review opt-out before admitting any repair", async () => {
  const { registry, owner, input, completeChild, close, spend } = await ownerFixture();
  try {
    const repair = vi.spyOn(registry, "submitFactoryLaunchTurn");
    input.step = normalizeFactoryPrLateSteps([{ ...input.step, resolveFindings: false, fixRounds: 2 }])
      .find((step) => step.kind === "review")!;
    expect(await owner().advance(input)).toMatchObject({ status: "running" });
    await completeChild(true);
    expect(await owner().advance({ ...input, resume: true })).toMatchObject({ status: "blocked" });
    expect(repair).not.toHaveBeenCalled();
    expect(spend.reserveSpend).toHaveBeenCalledOnce();
  } finally { await close(); }
});

it.each(["repair", "limit"])("keeps a refused %s receipt without rearming, resubmitting or retaining busy state", async kind => {
  const { registry, owner, input, overlayStore, spend, codexClient, close, reservations } = await ownerFixture();
  try {
    if (kind === "repair") overlayStore.recordAgentReviewRepair(thread, "fix");
    else for (const turnId of ["one", "two", "three"]) expect(overlayStore.claimAgentReview({ ...thread, turnId })).toBeUndefined();
    const budget = overlayStore.readAgentReviewBudget(thread);
    const claim = vi.spyOn(overlayStore, "claimAgentReview");
    const settle = vi.fn(async (_actualUsd: number) => {});
    spend.reserveSpend.mockResolvedValue(settle);
    const first = await owner().advance(input);
    expect(first).toMatchObject({ status: "blocked", reason: expect.stringContaining(kind === "repair" ? "after a review-fix" : "limit") });
    expect(registry.threadSettleBusy(thread)).toBeFalsy();
    expect(reservations.some(reservation => reservation.ownsReservation())).toBe(false);
    expect(await owner().advance({ ...input, resume: true })).toEqual(first);
    expect(claim).toHaveBeenCalledOnce();
    expect(claim.mock.calls[0]![0]).toEqual({
      ...thread, turnId: "audit", diff: JSON.stringify([input.worktreePath, input.baseOid, input.headOid]),
    });
    expect(overlayStore.readAgentReviewBudget(thread)).toEqual(budget);
    expect(settle.mock.calls).toEqual([[0]]);
    expect(spend.reserveSpend).toHaveBeenCalledOnce();
    expect(codexClient.lastStartThreadParams).toBeUndefined();
    expect(codexClient.startTurnCallCount).toBe(0);
  } finally { await close(); }
});

it.each([false, true])("only a review against the requested base covers the same head (moved=%s)", async (moved) => {
  const { registry, reviews, owner, input, cwd, codexClient, close } = await ownerFixture();
  try {
    registry.setPwrAgentThreadTodoHandler({
      add: vi.fn(), update: vi.fn(), list: vi.fn(), resolve: vi.fn(),
      reviews: { record: vi.fn(), update: vi.fn(), list: (identity, status) => reviews.list({ ...identity, status }) },
    });
    reviews.record(thread, {
      sourceKey: "prior", title: "Earlier review", items: [],
      context: { workspacePath: cwd, headCommit: input.headOid, baseCommit: input.baseOid,
        baseBranch: moved ? "a".repeat(40) : input.baseOid },
    });
    const first = await owner().advance(input);
    expect(first).toMatchObject({ status: moved ? "running" : "blocked" });
    if (!moved) {
      expect(first).toMatchObject({ reason: expect.stringContaining("already covered") });
      expect(await owner().advance({ ...input, resume: true })).toEqual(first);
      expect(registry.threadSettleBusy(thread)).toBeFalsy();
    }
    expect(codexClient.startTurnCallCount).toBe(moved ? 1 : 0);
  } finally { await close(); }
});

it("rejects an inconclusive managed verdict instead of converting it to a clean review", async () => {
  const { owner, input, completeChild, close, overlayStore } = await ownerFixture();
  try {
    expect(await owner().advance(input)).toMatchObject({ status: "running" });
    await completeChild(false);
    const row = (await overlayStore.getThreadOverlayState(thread))?.managedReviewEntries?.find((e) => e.id.endsWith(":result"));
    expect(row?.output?.overall_correctness).not.toBe("patch is correct");
    expect(row?.pinnedBranchReview?.verdict).toBe("inconclusive");
    expect(await owner().advance({ ...input, resume: true })).toMatchObject({ status: "blocked" });
  } finally { await close(); }
});

it("reconciles only the original managed child and blocks an orphaned receipt after restart", async () => {
  const { owner, input, registry, close, spend, codexClient } = await ownerFixture();
  try {
    expect(await owner().advance(input)).toMatchObject({ status: "running", turnId: "review-turn" });
    input.resume = true;
    expect(await owner().advance(input)).toMatchObject({ status: "running", turnId: "review-turn" });
    const [live] = registry.reviewsInProgress();
    vi.spyOn(registry, "reviewsInProgress").mockReturnValue([{ ...live!, factoryLaunchId: "other" }]);
    expect(await owner().advance(input)).toMatchObject({
      status: "blocked", reason: expect.stringContaining("Missing managed review result"),
    });
    expect(spend.reserveSpend).toHaveBeenCalledOnce();
    expect(codexClient.startTurnCallCount).toBe(1);
  } finally { await close(); }
});

it("delivers the saved prompt to the author at Terra medium without changing model preferences", async () => {
  const { owner, input, registry, close, codexClient, cwd, overlayStore, reservations } = await ownerFixture(true);
  try {
    const preference = vi.spyOn(overlayStore, "setThreadModelSettings");
    const route = vi.fn(async () => ({ model: "unattested", reasoningEffort: "high" }));
    vi.spyOn(registry, "turnRouting", "get").mockReturnValue({ route, accepted: vi.fn() } as unknown as typeof registry.turnRouting);
    input.step = { kind: "prompt", id: "investigate", label: "Audit", gate: "auto", text: "Inspect the saved workflow" };
    expect(await owner().advance(input)).toMatchObject({ status: "running", turnId: "audit" });
    expect(codexClient.lastStartTurnParams).toMatchObject({ model, reasoningEffort: "medium", cwd, threadId: thread.threadId });
    expect(JSON.stringify(codexClient.lastStartTurnParams?.input)).toContain("Inspect the saved workflow");
    expect(reservations.map((r) => r.kind)).toEqual(["turn"]);
    expect(reservations[0]!.ownsReservation()).toBe(false);
    expect(route).not.toHaveBeenCalled();
    expect(preference).not.toHaveBeenCalled();
  } finally { await close(); }
});

it.each(["admit", "cancel", "exclude"])("pins the selected PR Late model before submission (%s)", async action => {
  const { owner, input, routing, registry, close, codexClient, spend } = await ownerFixture(true);
  try {
    vi.spyOn(registry, "turnRouting", "get").mockReturnValue(routing);
    input.step = { kind: "prompt", id: "investigate", label: "Audit", gate: "auto", text: "Inspect" };
    input.automation.models.fallback = "alternative";
    Object.assign(input.automation, { modelOptions: { fallback: { reasoningEffort: "high" } } });
    routing.storage.upsert(parseTurnRoutingRule({
      id: "temporary", match: { projectKey: input.projectKey, stepKind: "prompt" }, set: {},
      group: [{ backend: "codex", model: "unapproved" }, { backend: "codex", model: "alternative", reasoningEffort: "high" }],
      factory: { startsAt: Date.now() - 1_000, expiresAt: Date.now() + 60_000 },
    }));
    if (action === "exclude") input.automation.excludedThreadRefs.push(input.item.threadRef);
    if (action === "cancel") input.authorize = async () => { routing.storage.delete("temporary"); };
    const result = await owner().advance(input);
    if (action !== "admit") {
      expect(result.status).toBe(action === "exclude" ? "blocked" : "deferred");
      expect(spend.reserveSpend).not.toHaveBeenCalled();
      expect(codexClient.startTurnCallCount).toBe(0);
    } else {
      expect(result.status).toBe("running");
      expect(codexClient.lastStartTurnParams).toMatchObject({ model: "alternative", reasoningEffort: "high" });
      routing.storage.delete("temporary");
      expect(await owner().advance({ ...input, resume: true })).toMatchObject({ status: "running" });
      expect(codexClient.startTurnCallCount).toBe(1);
    }
  } finally { await close(); }
});

it("refuses a below-floor Codex reviewer before reserving spend or starting a child", async () => {
  const { owner, input, close, spend, codexClient } = await ownerFixture();
  try {
    input.automation.models.review = model;
    expect(await owner().advance(input)).toMatchObject({ status: "blocked", reason: expect.stringContaining("GPT-6.2-Sol") });
    expect(spend.reserveSpend).not.toHaveBeenCalled();
    expect(codexClient.startTurnCallCount).toBe(0);
  } finally { await close(); }
});

it("holds Terra before reserving spend when the owner's catalog omits medium", async () => {
  const { owner, input, registry, close, spend, codexClient } = await ownerFixture();
  try {
    input.step = { kind: "prompt", id: "investigate", label: "Audit", gate: "auto", text: "Inspect" };
    const providers = await registry.listBackends();
    providers.backends[0]!.launchpadOptions!.models![0]!.reasoningEfforts = ["high"];
    expect(await owner().advance(input)).toMatchObject({ status: "blocked", reason: expect.stringContaining("medium") });
    expect(spend.reserveSpend).not.toHaveBeenCalled();
    expect(codexClient.startTurnCallCount).toBe(0);
  } finally { await close(); }
});

it("stops on a failed skill refresh even if the returned cache contains all three names", async () => {
  const { owner, input, registry, close, spend, cwd } = await ownerFixture();
  try {
    vi.mocked(registry.listSkills).mockResolvedValue({ data: [{
      cwd, errors: ["Could not refresh"], skills: FACTORY_PR_LATE_SKILLS.map((name) => ({ name })),
    }] });
    input.step = { kind: "prompt", id: "investigate", label: "Audit", gate: "auto", text: "Investigate" };
    expect(await owner().advance(input)).toMatchObject({ status: "blocked", reason: expect.stringMatching(/skill catalog/) });
    expect(spend.reserveSpend).not.toHaveBeenCalled();
  } finally { await close(); }
});

it("recovers an older failure without an assistant message after a lost terminal callback", async () => {
  const { owner, input, registry, close, codexClient } = await ownerFixture(true);
  try {
    input.step = { kind: "prompt", id: "investigate", label: "Audit", gate: "auto", text: "Inspect the saved workflow" };
    expect(await owner().advance(input)).toMatchObject({ status: "running", turnId: "audit" });
    vi.spyOn(registry, "readThread").mockImplementation(async ({ before }) => ({
      ...thread, fetchedAt: Date.now(), replay: {
        entries: before
          ? [{ type: "message", role: "user", id: "prompt", text: "Investigate", turn: { id: "audit", status: "failed" } }]
          : [{ type: "message", role: "assistant", id: "unrelated", text: "Success", turn: { id: "other", status: "completed" } }],
        pagination: { supportsPagination: true, hasPreviousPage: !before, previousCursor: "older" }, messages: [],
      },
    } as Awaited<ReturnType<typeof registry.readThread>>));
    expect(await owner().advance({ ...input, resume: true })).toMatchObject({
      status: "blocked", reason: expect.stringContaining("audit failed"),
    });
    expect(codexClient.startTurnCallCount).toBe(1);
  } finally { await close(); }
});

it("keeps operator restrictions on both a cross-provider reviewer and an implementing turn", async () => {
  const { registry, input, close, codexClient, cwd } = await ownerFixture();
  try {
    setProviderAutomationPoliciesResolver(() => ({ codex: { provider: "codex", mode: "require_human_dispatch" } }));
    await expect(registry.startFactoryLaunchReview({
      ...thread, backend: "claude", reviewBackend: "codex", model, cwd, afterReview: "auto-fix",
      runMode: "pwragent-sub-agent", target: { type: "baseBranch", branch: input.baseOid },
    }, { ...input, investigationTurnId: "audit" })).rejects.toThrow(/manual|operator|human/i);
    await expect(registry.submitFactoryLaunchTurn({
      ...thread, model, input: [{ type: "text", text: "Audit" }],
    }, { ...input, model })).rejects.toThrow(/manual|operator|human/i);
    expect(codexClient.lastStartThreadParams).toBeUndefined();
    expect(codexClient.startTurnCallCount).toBe(0);
  } finally { await close(); }
});

it("rechecks a revoked grant after the independent child was created", async () => {
  const { registry, owner, input, close, codexClient, spend } = await ownerFixture();
  try {
    const settle = vi.fn(async (_actualUsd: number) => {});
    spend.reserveSpend.mockResolvedValue(settle);
    const check = input.authorizeReserved!;
    input.authorizeReserved = async (pin) => {
      await check(pin);
      if (codexClient.lastStartThreadParams) throw new Error("Automation paused");
    };
    expect(await owner().advance(input)).toMatchObject({ status: "blocked", reason: "Automation paused" });
    expect(await owner().advance({ ...input, resume: true })).toMatchObject({ status: "blocked" });
    expect(settle.mock.calls).toEqual([[0]]);
    expect(spend.reserveSpend).toHaveBeenCalledOnce();
    expect(codexClient.startTurnCallCount).toBe(0);
    expect([...registry.reviewsInProgress()]).toHaveLength(0);
  } finally { await close(); }
});

it("does not exempt an unrelated pending request inside its own turn reservation", async () => {
  const { registry, owner, input, close, codexClient } = await ownerFixture(true);
  try {
    const check = input.authorizeReserved!;
    input.authorizeReserved = async (pin) => {
      await check(pin);
      vi.spyOn(registry, "getPendingRequestForThread").mockReturnValue(
        { ...thread } as unknown as ReturnType<typeof registry.getPendingRequestForThread>,
      );
    };
    input.step = { kind: "prompt", id: "investigate", label: "Audit", gate: "auto", text: "Inspect" };
    expect(await owner().advance(input)).toMatchObject({ status: "blocked", reason: expect.stringContaining("competing") });
    expect(codexClient.startTurnCallCount).toBe(0);
  } finally { await close(); }
});

it("delivers the repair to the author at Terra medium and records signed settlement without any PR", async () => {
  vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
  const { registry, owner, input, close, codexClient, cwd, completeChild, overlayStore, git, reviews, tempDir, reservations } = await ownerFixture();
  try {
    const preference = vi.spyOn(overlayStore, "setThreadModelSettings");
    const migrate = vi.spyOn(registry, "applyThreadModelMigration");
    const implementation = vi.spyOn(registry, "submitFactoryLaunchTurn");
    const route = vi.fn(async () => ({ model: "unattested", reasoningEffort: "high" }));
    vi.spyOn(registry, "turnRouting", "get").mockReturnValue({ route, accepted: vi.fn() } as unknown as typeof registry.turnRouting);
    expect(await owner().advance(input)).toMatchObject({ status: "running", turnId: "review-turn" });
    expect(codexClient.lastStartTurnParams).toMatchObject({ model: reviewModel, reasoningEffort: "high", cwd, threadId: "independent" });
    await completeChild(true);
    input.resume = true;
    expect(await owner().advance(input)).toMatchObject({ status: "running", turnId: "fix" });
    expect(codexClient.lastStartTurnParams).toMatchObject({ model, reasoningEffort: "medium", cwd, threadId: thread.threadId });
    expect(reservations.map((r) => r.kind)).toEqual(["review", "review", "turn"]);
    expect(reservations.some((r) => r.ownsReservation())).toBe(false);
    expect(route).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
    expect(preference).not.toHaveBeenCalled();
    await codexClient.emit({ method: "turn/started", params: { ...thread, turnId: "fix", turn: { id: "fix" } } });
    expect(overlayStore.readAgentReviewBudget(thread)?.lockedAfterRepair).toBe(true);
    const review = reviews.list({ ...thread, status: "all" })[0]!;
    expect(review.items).toHaveLength(1);
    expect(implementation.mock.calls[0]![0]).toMatchObject({
      ...thread, reviewFix: true, messageOrigin: { reviewAutoFix: { reviewId: review.id, findingCount: 1 } },
    });
    const itemId = review.items[0]!.id;
    const key = join(tempDir, "owner-disposable");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
    const signers = join(tempDir, "allowed");
    writeFileSync(signers, "fixture@example.invalid " + readFileSync(key + ".pub", "utf8"));
    git("config", "gpg.format", "ssh");
    git("config", "gpg.ssh.allowedSignersFile", signers);
    git("config", "user.signingKey", key);
    writeFileSync(join(cwd, "test.txt"), "fixed");
    git("commit", "-am", "fix", "-S");
    input.headOid = git("rev-parse", "HEAD");
    reviews.update({ id: review.id, itemId, status: "addressed", note: "Verified missing case" }, "agent", thread);
    expect(reviews.get(review.id)?.fixedThroughCommit).toBeUndefined();
    await codexClient.emit({
      method: "turn/completed",
      params: { ...thread, turnId: "fix", turn: { id: "fix", status: "completed", output: [] } },
    });
    const technique = { command: "pnpm test", result: "passed" };
    const text = "FACTORY_EVIDENCE " + JSON.stringify({
      headOid: input.headOid, model: technique, simulation: technique, scaling: technique,
      commits: [input.headOid], regressions: [{ name: "missing case", red: "missing", green: "covered" }], verified: [itemId],
    });
    vi.spyOn(registry, "readThread").mockImplementation(async ({ before }) => ({
      ...thread, fetchedAt: Date.now(), replay: {
        entries: before ? [{ type: "message", role: "assistant", id: "reply", text, turn: { id: "fix", status: "completed" } }] : [],
        pagination: { supportsPagination: true, hasPreviousPage: !before, previousCursor: "older" }, messages: [],
      },
    } as Awaited<ReturnType<typeof registry.readThread>>));
    const { result, writes } = await measureSqliteWrites(() => owner().advance(input));
    expect(result).toMatchObject({ status: "completed", evidence: { reviewedHeadOid: input.headOid, reviewId: review.id } });
    expect(reviews.get(review.id)?.fixedThroughCommit).toBe(input.headOid);
    expectSqliteWriteBudget({
      scenario: "factory-launch-settled-review",
      note: "One signed repair settlement on the implementing thread before it has a PR.",
      writes,
    });
    if (result.status !== "completed") throw new Error("Missing expected completion");
    input.item.run!.done.push(result.evidence);
    await owner().validate(input);
  } finally { await close(); }
});

it("rechecks the implementation authorization after preparation and does not dispatch on substitution", async () => {
  const { registry, input, close, codexClient } = await ownerFixture();
  try {
    const authorize = vi.fn(async () => {}).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Paused"));
    const params = { ...thread, model, input: [{ type: "text" as const, text: "Audit" }] };
    await expect(registry.submitFactoryLaunchTurn(params, { ...input, model, authorize })).rejects.toThrow("Paused");
    await expect(registry.submitFactoryLaunchTurn(params, { ...input, model: "different" })).rejects.toThrow(/model/);
    expect(codexClient.startTurnCallCount).toBe(0);
  } finally { await close(); }
});

it("dispatches explicit Factory review and repair efforts through the registry", async () => {
  const { owner, input, close, codexClient, completeChild } = await ownerFixture();
  try {
    input.automation.modelOptions = { review: { reasoningEffort: "high" }, repair: { reasoningEffort: "high" } };
    expect(await owner().advance(input)).toMatchObject({ status: "running", turnId: "review-turn" });
    expect(codexClient.lastStartTurnParams).toMatchObject({ reasoningEffort: "high", threadId: "independent" });
    await completeChild(true);
    input.resume = true;
    expect(await owner().advance(input)).toMatchObject({ status: "running", turnId: "fix" });
    expect(codexClient.lastStartTurnParams).toMatchObject({ reasoningEffort: "high", threadId: thread.threadId });
  } finally { await close(); }
});

it.each([true, false])("forwards only the verified Factory account into Claude admission (match = %s)", async (match) => {
  const { registry, cwd, close } = await ownerFixture(true);
  try {
    const backend = registry["claudeBackend"];
    const factoryAccountId = "a".repeat(64);
    const threadId = "claude-fixture";
    vi.spyOn(registry, "resolveThreadWorkspaceCwd").mockResolvedValue(cwd);
    vi.spyOn(backend, "summary").mockReturnValue({
      ...backend.summary(), launchpadOptions: { models: [{ id: "opus", supportsReasoning: true, reasoningEfforts: ["high"] }] },
    });
    const identity = vi.spyOn(backend, "factorySessionAccountId").mockReturnValue(match ? factoryAccountId : undefined);
    const send = vi.spyOn(backend, "startTurn").mockResolvedValue({ backend: "claude", threadId, turnId: "audit" });
    const submit = () => registry.submitFactoryLaunchTurn({
      backend: "claude", threadId, model: "opus", input: [{ type: "text", text: "Inspect" }],
    }, { model: "opus", reasoningEffort: "high", worktreePath: cwd, authorize: async () => {}, factoryAccountId });
    if (match) {
      const failure = new Error("Claude reconfiguration refused.");
      send.mockRejectedValueOnce(failure);
      await expect(submit()).rejects.toBeInstanceOf(FactoryDispatchRefused);
      send.mockImplementationOnce(async (params) => {
        params.factorySubmitting?.();
        throw failure;
      });
      await expect(submit()).rejects.toBe(failure);
      await submit();
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ threadId, factoryAccountId, model: "opus", reasoningEffort: "high" }));
    } else {
      await expect(submit()).rejects.toBeInstanceOf(FactoryDispatchRefused);
      expect(send).not.toHaveBeenCalled();
    }
    expect(identity).toHaveBeenCalledWith(threadId, "opus");
  } finally { await close(); }
});
