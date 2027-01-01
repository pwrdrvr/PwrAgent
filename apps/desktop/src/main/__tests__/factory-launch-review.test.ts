import type { BackendSummary } from "@pwragent/shared/contracts/backend";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { SqliteFactoryWorkflowRunStore } from "@pwragent/sqlite-storage/factory-workflow-run-store";
import { factoryLaunchAuthority } from "../factory/factory-launch-authority";
import { factoryModelPlan } from "../factory/factory-project-setup";
import { selectFactoryCoding } from "../factory-selection";
import { measureSqliteWrites, SQLITE_WRITE_METRICS_ENV } from "../state/sqlite-write-metrics";
import { StateDb } from "../state/state-db";
import { expectSqliteWriteBudget } from "./fixtures/sqlite-write-budget";
import { equivalentLaunchChange, launchFork, uxPath } from "../factory/factory-launch-change";
import { factoryLaunchUx } from "../factory/factory-launch-ux";
import { runIsolatedGitSync } from "./helpers/isolated-git";
import { mkdirSync, readFileSync, readdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { FACTORY_PR_LATE_SKILLS, type FactoryLocalItem, type FactoryWorkflowRun } from "@pwragent/shared/factory-workflow";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import type { AppServerThreadReviewEntry } from "@pwragent/shared/contracts/normalized-app-server";
import { idleCodexThreadActivity, transition } from "../app-server/codex-thread-activity";
import { assertFactoryTurnPin, FactoryDispatchRefused, factoryReservation } from "../app-server/factory-turn-pin";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { createSimulatedClock } from "./helpers/dst-kit";
import { createFactoryAutomaticScheduler, FactoryLaunchHeld, type FactoryLaunchInput } from "../factory-automatic-scheduler";
import { createFactoryLaunchReview } from "../factory/factory-launch-review";
import { FactoryReviewRefused } from "../factory/factory-launch-failure";
import type { LaunchReviewPorts } from "../factory/factory-launch-review-ports";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const headOid = "1".repeat(40);
const baseOid = "2".repeat(40);
const fixed = "3".repeat(40);
const identity = { backend: "codex" as const, threadId: "implementer" };
const technique = { command: "pnpm test", result: "passed" };

it.each(["turn", "review"] as const)("invalidates a %s pin on competing work or a new reservation for the same ID", async (kind) => {
  const owner = {};
  const turnId = kind === "turn" ? "pending:implementer" : "claim";
  let queued = false;
  let state = transition(idleCodexThreadActivity(), { type: "reserve", reservation: { owner, kind } });
  if (kind === "turn") state = transition(state, { type: "announced", turnId, order: 1 });
  const reservation = factoryReservation(kind, turnId, owner, () => state, () => queued);
  expect(reservation.ownsReservation()).toBe(true);
  queued = true;
  expect(reservation.ownsReservation()).toBe(false);
  queued = false;
  const pin = {
    model: "gpt-6.1-terra", worktreePath: "/work",
    authorize: async () => { state = transition(state, { type: "announced", turnId: "other", order: 2 }); },
  };
  await expect(assertFactoryTurnPin(pin, { ...pin, reasoningEffort: "high" }, "/work", reservation)).rejects.toThrow(/effort/);
  await expect(assertFactoryTurnPin(pin, { ...pin, reasoningEffort: "medium" }, "/elsewhere", reservation)).rejects.toThrow(/worktree/);
  await expect(assertFactoryTurnPin(pin, { ...pin, reasoningEffort: "medium" }, "/work", reservation)).rejects.toThrow(/reservation/);
  state = transition(state, { type: "unregistered", turnId: "other" });
  expect(reservation.ownsReservation()).toBe(true);
  state = transition(state, { type: "release", owner });
  state = transition(state, { type: "reserve", reservation: { owner: {}, kind } });
  expect(reservation.ownsReservation()).toBe(false);
});

function report(head = headOid, extra = {}) {
  return "FACTORY_EVIDENCE " + JSON.stringify({
    model: technique, simulation: technique, scaling: { notApplicable: "No growing input" },
    headOid: head, commits: [], regressions: [], verified: [], ...extra,
  });
}

function fixture(kind: "prompt" | "review" = "review") {
  const directory = mkdtempSync(join(tmpdir(), "launch-review-"));
  directories.push(directory);
  const input: FactoryLaunchInput = {
    ...identity, claimId: "owner-claim", baseOid, headOid, baseBranch: "main", branch: "topic",
    projectKey: "directory:/repo", ownerProjectKey: "directory:/repo", worktreePath: "/work",
    policyKey: "policy", planDigest: "plan", openPrAuthority: "ask", resume: false, authorize: vi.fn(async () => {}),
    step: { id: kind === "prompt" ? "investigate" : "review", label: kind, gate: "auto", kind },
    automation: {
      mode: "live", paused: false, excludedThreadRefs: [], spendUsd: 10, mergeAuthority: "observe", repairAuthority: "ask",
      models: { investigation: "gpt-6", review: "gpt-6", repair: "gpt-6" },
    },
    item: { threadRef: "codex:implementer" } as FactoryLocalItem,
  };
  const review: ThreadReview = {
    ...identity, origin: "automatic", sourceKey: "managed-review:r:result", id: "review-id",
    title: "Review", status: "open", items: [{ id: "finding", status: "open", title: "Fix sorting", createdAt: 0, updatedAt: 0 }],
    createdAt: 0, updatedAt: 0,
  };
  const entry = {
    type: "review", id: review.sourceKey, review: "Review", turn: { id: "r", status: "completed" },
    reviewer: { backend: "codex", model: "gpt-6" },
    context: { workspacePath: "/work", gitBranch: "topic", baseBranch: baseOid, headCommit: headOid, baseCommit: baseOid },
    output: { overall_correctness: "patch is incorrect", overall_explanation: "Sorting", findings: [{}] },
  } as AppServerThreadReviewEntry;
  let turns = 0;
  const ports: LaunchReviewPorts = {
    evidenceDir: directory, inspect: async () => baseOid, verifySignedRange: vi.fn(async () => {}),
    maxTurnUsd: () => 1, reserveSpend: vi.fn(async () => async () => {}),
    savedPrompt: () => "Run my saved investigation", listSkills: async () => FACTORY_PR_LATE_SKILLS.map((name) => ({ name })),
    startTurn: vi.fn(async () => ({ turnId: "work-" + ++turns })),
    startReview: vi.fn(async () => ({ ...identity, turnId: "r", reviewThreadId: "child" })),
    readReview: async () => ({ entry, review }), readTurn: async () => ({ status: "completed", text: report() }),
  };
  const owner = () => createFactoryLaunchReview(ports);
  const resume = async () => owner().advance({ ...input, resume: true });
  return { input, review, entry, ports, owner, resume };
}

it.each(FACTORY_PR_LATE_SKILLS)("blocks the saved prompt before spending when %s is missing on the owner", async (missing) => {
  const { ports, owner, input } = fixture("prompt");
  ports.listSkills = async () => FACTORY_PR_LATE_SKILLS.map((name) => ({ name, enabled: name !== missing }))
    .concat({ name: "ge-scaling-audit", enabled: false });
  expect(await owner().advance(input)).toMatchObject({ status: "blocked", reason: expect.stringContaining(missing) });
  expect(ports.startTurn).not.toHaveBeenCalled();
  expect(ports.reserveSpend).not.toHaveBeenCalled();
});

it("runs the saved prompt once in the exact worktree and refuses an incomplete technique report", async () => {
  const { input, ports, owner, resume } = fixture("prompt");
  expect(await owner().advance(input)).toMatchObject({ status: "running", turnId: "work-1" });
  const prompt = vi.mocked(ports.startTurn).mock.calls[0]![1].prompt;
  for (const phrase of ["Run my saved investigation", "/work", "No push", ...FACTORY_PR_LATE_SKILLS]) {
    expect(prompt).toContain(phrase);
  }
  ports.readTurn = async () => ({ status: "completed", text: report(headOid, { simulation: undefined }) });
  expect(await resume()).toMatchObject({ status: "blocked" });
  expect(ports.startTurn).toHaveBeenCalledTimes(1);
});

it("scopes terminal redelivery to the actual turn and remembers failure across restart", async () => {
  const { input, owner, resume } = fixture("prompt");
  await owner().advance(input);
  owner().onTerminal({ ...identity, turnId: "stale", status: "completed" });
  owner().onTerminal({ ...identity, turnId: "work-1", status: "failed" });
  owner().onTerminal({ ...identity, turnId: "work-1", status: "completed" });
  expect(await resume()).toMatchObject({ status: "blocked", reason: expect.stringContaining("failed") });
});

it("blocks an uncertain dispatch on restart instead of buying a second turn", async () => {
  const { input, owner, resume, ports } = fixture();
  vi.mocked(ports.startReview).mockRejectedValue(new Error("lost acceptance"));
  expect(await owner().advance(input)).toMatchObject({ status: "blocked" });
  expect(await resume()).toMatchObject({ status: "blocked" });
  expect(ports.startReview).toHaveBeenCalledTimes(1);
});

it("pins the managed review and routes at most two fresh repair turns to the actual implementer", async () => {
  const { input, owner, resume, ports, review } = fixture();
  await owner().advance(input);
  expect(ports.startReview).toHaveBeenCalledWith(input, expect.objectContaining({
    ...identity, cwd: "/work", runMode: "pwragent-sub-agent", afterReview: "auto-fix", target: { type: "baseBranch", branch: baseOid },
  }));
  expect(await resume()).toMatchObject({ status: "running", turnId: "work-1" });
  expect(await resume()).toMatchObject({ status: "running", turnId: "work-2" });
  expect(await resume()).toMatchObject({ status: "blocked", reason: expect.stringContaining("2/2") });
  expect(ports.startReview).toHaveBeenCalledTimes(1);
  expect(ports.startTurn).toHaveBeenCalledTimes(2);
  expect(ports.startTurn).toHaveBeenCalledWith(expect.objectContaining(identity), expect.objectContaining({ repair: review }));
  expect(review.items[0]!.status).toBe("open");
});

it("reconciles a signed repair at a new Commit pause without starting another paid round", async () => {
  const { input, owner, resume, ports } = fixture();
  await owner().advance(input);
  await resume();
  input.headOid = fixed;
  input.item.disposition = {
    lane: "needs_you", reasonRank: 2, pillKind: "paused", pill: "Paused", auto: false, reasonLine: "Paused after Commit",
    pausedAfter: { phase: "pre_pr", status: "done", step: { id: "commit", kind: "commit", label: "Commit", gate: "pause" } },
  };
  ports.readTurn = async () => ({ status: "completed", text: report(fixed, {
    commits: [fixed], regressions: [{ name: "sort", red: "unstable order", green: "stable" }], verified: [],
  }) });
  expect(await resume()).toMatchObject({ status: "blocked", reason: expect.stringContaining("pause") });
  expect(ports.startTurn).toHaveBeenCalledOnce();
  expect(ports.reserveSpend).toHaveBeenCalledTimes(2);
});

it("rechecks actual settlement and all signed fixes through the verified head before publication", async () => {
  const { input, owner, resume, ports, review } = fixture();
  await owner().advance(input);
  await resume();
  review.status = "handled";
  const finding = review.items[0]!;
  finding.status = "addressed";
  finding.resolution = { actor: "agent", at: 1, note: "Fixed sorting" };
  input.headOid = review.fixedThroughCommit = fixed;
  ports.readTurn = async () => ({ status: "completed", text: report(fixed, {
    commits: [fixed], regressions: [{ name: "sort", red: "unstable order", green: "stable" }], verified: ["finding"],
  }) });
  const done = await resume();
  expect(done).toMatchObject({
    status: "completed", investigation: { stepId: "investigate", headOid: fixed },
    evidence: { reviewId: review.id, headOid: fixed, reviewedHeadOid: fixed, turnId: "r" },
  });
  if (done.status !== "completed") throw new Error("Missing completion");
  input.item.run = { done: [done.evidence] } as FactoryWorkflowRun;
  input.step = { ...input.step, id: "open_pr", kind: "open_pr" };
  await owner().validate(input);
  expect(ports.verifySignedRange).toHaveBeenCalledTimes(2);
  finding.status = "declined";
  await expect(owner().validate(input)).rejects.toThrow(/finding/);
});

it("stops stale, unrelated or inconclusive reviews before issuing repairs", async () => {
  const { input, owner, entry, ports, resume } = fixture();
  await owner().advance(input);
  entry.context!.headCommit = fixed;
  expect(await resume()).toMatchObject({ status: "blocked" });
  entry.context!.headCommit = headOid;
  input.baseOid = fixed;
  expect(await resume()).toMatchObject({ status: "blocked" });
  expect(ports.startTurn).not.toHaveBeenCalled();
});

it("admits one charged turn and one skill lookup per owner for racing wakes of the same claim", async () => {
  const { input, ports, owner } = fixture("prompt");
  const skills = vi.spyOn(ports, "listSkills");
  const worker = owner();
  await Promise.all([worker.advance(input), worker.advance(input), owner().advance(input)]);
  expect(skills).toHaveBeenCalledTimes(2);
  expect(ports.reserveSpend).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "investigation" }));
  expect(ports.startTurn).toHaveBeenCalledTimes(1);
});

it("does not auto-fix in a non-independent child or with a missing cost bound", async () => {
  const { input, ports, owner, resume } = fixture();
  ports.maxTurnUsd = () => undefined;
  expect(await owner().advance(input)).toMatchObject({ status: "blocked" });
  expect(ports.reserveSpend).not.toHaveBeenCalled();
  ports.maxTurnUsd = () => 0;
  ports.startReview = async () => ({ ...identity, turnId: "r", reviewThreadId: identity.threadId });
  expect(await owner().advance(input)).toMatchObject({ status: "blocked" });
  expect(await resume()).toMatchObject({ status: "blocked" });
  expect(ports.startTurn).not.toHaveBeenCalled();
});

it("requires separate reservations for review and repairs and stops at the first denied round", async () => {
  const { input, owner, resume, ports } = fixture();
  const claims = vi.mocked(ports.reserveSpend);
  claims.mockResolvedValueOnce(async () => {}).mockResolvedValueOnce(async () => {})
    .mockRejectedValueOnce(new Error("Daily charge ceiling reached"));
  await owner().advance(input);
  await resume();
  expect(await resume()).toMatchObject({ status: "blocked", reason: expect.stringMatching(/ceiling/) });
  expect(await resume()).toMatchObject({ status: "blocked" });
  expect(claims.mock.calls.map(([request]) => [request.kind, request.maxUsd]))
    .toEqual([["review", 1], ["repair", 1], ["repair", 1]]);
  expect(new Set(claims.mock.calls.map(([request]) => request.claimId)).size).toBe(3);
  expect(ports.startTurn).toHaveBeenCalledOnce();
});

it("refunds a proven pre-dispatch refusal, retaining the charge for an ambiguous provider reply", async () => {
  for (const uncertain of [false, true]) {
    const { input, owner, ports } = fixture();
    const settle = vi.fn(async () => {});
    ports.reserveSpend = async () => {
      if (!uncertain) input.authorize = async () => { throw new Error("Paused"); };
      return settle;
    };
    ports.startReview = async () => { throw new Error("Transport lost"); };
    expect(await owner().advance(input)).toMatchObject({ status: "blocked" });
    expect(settle.mock.calls).toEqual(uncertain ? [] : [[0]]);
  }
});

it("never keys a durable callback to a reusable pending provider placeholder", async () => {
  const { input, owner, ports, resume } = fixture("prompt");
  ports.startTurn = async () => ({ turnId: "pending:" + input.threadId });
  expect(await owner().advance(input)).toMatchObject({ status: "blocked" });
  expect(await resume()).toMatchObject({ status: "blocked" });
});

it.each(["prompt", "review"] as const)("blocks a lost %s terminal after owner restart without redispatch", async (kind) => {
  const { input, owner, ports, resume } = fixture(kind);
  ports.readReview = async () => undefined;
  ports.readTurn = async () => undefined;
  ports.active = () => false;
  await owner().advance(input);
  expect(await resume()).toMatchObject({ status: "blocked" });
  expect(ports.reserveSpend).toHaveBeenCalledOnce();
});

it("names already addressed findings for final verification while editing only open findings", async () => {
  const { input, owner, ports, review, resume, entry } = fixture();
  review.items.push({ ...review.items[0]!, id: "second" });
  entry.output!.findings.push(entry.output!.findings[0]!);
  await owner().advance(input);
  await resume();
  review.items[0]!.status = "addressed";
  review.items[0]!.resolution = { actor: "agent", at: 1, note: "Sorted" };
  await resume();
  const prompt = vi.mocked(ports.startTurn).mock.calls[1]![1].prompt;
  expect(prompt).toContain("finding (addressed)");
  expect(prompt).toContain("second (open)");
});

it("pins Terra medium on investigation, independent review and repair requests", async () => {
  const { input, owner, ports, entry, resume } = fixture();
  const model = "gpt-6.1-terra";
  input.automation.models = { investigation: model, review: model, repair: model };
  entry.reviewer = { backend: "codex", model, reasoningEffort: "medium" };
  await owner().advance({ ...input, claimId: "investigate", step: { ...input.step, id: "investigate", kind: "prompt" } });
  await owner().advance(input);
  await resume();
  const settings = expect.objectContaining({ model, reasoningEffort: "medium" });
  expect(ports.startReview).toHaveBeenCalledWith(input, settings);
  expect(vi.mocked(ports.startTurn).mock.calls.map(([, request]) => request)).toEqual([settings, settings]);
});

it.each(["prompt", "review"] as const)("reconciles stale %s claims read-only and requires positive terminal evidence", async (kind) => {
  const { input, owner, ports } = fixture(kind);
  await owner().advance(input);
  const run = input.item.run = {
    ...identity, workflowId: "pr-late", done: [], updatedAt: 0, resumedGates: [],
    running: { stepId: input.step.id, startedAt: 0, claim: {
      claimId: input.claimId, planDigest: input.planDigest, projectKey: input.projectKey,
      worktreePath: input.worktreePath, branch: input.branch, baseBranch: input.baseBranch,
      headOid, baseOid, policyKey: input.policyKey,
    } },
  } as FactoryWorkflowRun;
  const stale = {
    ...input, resume: true, reconcileOnly: true, policyKey: "new", baseOid: fixed, planDigest: "new",
    automation: { ...input.automation, models: {} },
    authorize: vi.fn(async () => { throw new Error("No effects permitted"); }),
  };
  ports.inspect = vi.fn(async () => { throw new Error("No checkout inspection"); });
  ports.readReview = vi.fn(async () => { throw new Error("No review import"); });
  ports.readTurn = async () => undefined;
  expect(await owner().advance(stale)).toMatchObject({ status: "running" });
  const turnId = kind === "prompt" ? "work-1" : "r";
  owner().onTerminal({ ...identity, turnId, status: "completed" });
  expect(await owner().advance(stale)).toMatchObject({ status: "blocked", reason: expect.stringContaining(turnId) });
  run.running!.claim!.claimId = "other";
  expect(await owner().advance(stale)).toMatchObject({ status: "running" });
  expect(stale.authorize).not.toHaveBeenCalled();
  expect(ports.inspect).not.toHaveBeenCalled();
  expect(ports.readReview).not.toHaveBeenCalled();
  expect(ports.reserveSpend).toHaveBeenCalledOnce();
});

it.each(["refused", "unconfirmed", "malformed"])("reconciles a %s review after a restart and base move", async outcome => {
  const { ports, owner } = fixture();
  const board = automaticFixture();
  board.setup.automation.models.review = "gpt-6";
  const refusal = new FactoryReviewRefused("after_repair");
  vi.mocked(ports.startReview).mockRejectedValue(outcome === "unconfirmed"
    ? new Error("Lost reply") : new FactoryDispatchRefused(refusal));
  const complete = board.ports.owner.advance;
  const notice = vi.fn();
  board.ports.notifyFailure = notice;
  const first = createFactoryAutomaticScheduler(board.ports);
  board.ports.owner.advance = async input => {
    if (input.step.kind !== "review") return complete(input);
    const result = await owner().advance(input);
    first.dispose(); // Stop after the owner writes its receipt but before settlement.
    return result;
  };
  first.request();
  await first.drain();
  expect(board.item().run?.running?.stepId).toBe("review");
  if (outcome === "malformed") {
    const directory = join(ports.evidenceDir, "reviews");
    const file = readdirSync(directory).map(name => join(directory, name))
      .find(path => JSON.parse(readFileSync(path, "utf8")).refusal === "after_repair")!;
    writeFileSync(file, JSON.stringify({ headOid: board.checkout.headOid, refusal: "unknown" }));
  }
  board.git.baseTipCommit = fixed;
  const next = vi.fn();
  board.ports.owner.advance = async input => {
    if (input.reconcileOnly) return owner().advance(input);
    next(input.step.id, input.baseOid);
    return { status: "running", turnId: "new" };
  };
  const restart = createFactoryAutomaticScheduler(board.ports);
  restart.request();
  await restart.drain();
  restart.dispose();
  expect(board.errors).toEqual([]);
  expect(ports.startReview).toHaveBeenCalledOnce();
  expect(ports.reserveSpend).toHaveBeenCalledOnce();
  expect(ports.startTurn).not.toHaveBeenCalled();
  expect(notice).not.toHaveBeenCalled();
  if (outcome === "refused") {
    expect(board.item().run?.failed).toBeUndefined();
    expect(next.mock.calls).toEqual([["investigate", fixed]]);
  } else {
    expect(board.item().run?.failed?.reason).toContain("can't confirm");
    expect(next).not.toHaveBeenCalled();
  }
});

it("holds a superseded review while a later repair is uncertain even after the child terminal", async () => {
  const { input, owner, ports, resume } = fixture();
  await owner().advance(input);
  owner().onTerminal({ ...identity, turnId: "r", status: "completed" });
  expect(await resume()).toMatchObject({ status: "running", turnId: "work-1" });
  input.item.run = {
    ...identity, workflowId: "pr-late", done: [], resumedGates: [], updatedAt: 0,
    running: { stepId: "review", startedAt: 0, turnId: "r", claim: {
      claimId: input.claimId, projectKey: input.projectKey, worktreePath: input.worktreePath, branch: input.branch,
      baseBranch: input.baseBranch, headOid, baseOid, policyKey: input.policyKey, planDigest: input.planDigest,
    } },
  };
  ports.readTurn = async () => undefined;
  const stale = { ...input, resume: true, reconcileOnly: true, baseOid: fixed };
  expect(await owner().advance(stale)).toMatchObject({ status: "running" });
  owner().onTerminal({ ...identity, turnId: "work-1", status: "failed" });
  expect(await owner().advance(stale)).toMatchObject({ status: "blocked", reason: expect.stringContaining("work-1") });
  expect(ports.reserveSpend).toHaveBeenCalledTimes(2);
});

it.each(["skills", "spend", "reservation", "uncertain"])("recovers only a provably unstarted investigation after a hold during %s", async (phase) => {
  const clock = createSimulatedClock(100);
  const launch = automaticFixture();
  const { ports, owner, input } = fixture("prompt");
  launch.setup.automation.models = input.automation.models;
  launch.ports.now = clock.now;
  launch.ports.store.compareAndSet(undefined, {
    ...launch.identity, workflowId: "pr-late", heldUntil: 90, updatedAt: 1, done: [], resumedGates: [],
  });
  const budget = vi.fn(async () => {});
  if (phase === "skills") vi.spyOn(ports, "listSkills").mockImplementationOnce(async () => {
    clock.jump(-20);
    return FACTORY_PR_LATE_SKILLS.map((name) => ({ name }));
  });
  if (phase === "spend") vi.mocked(ports.reserveSpend).mockImplementationOnce(async () => {
    clock.jump(-20);
    return budget;
  });
  if (phase === "reservation") vi.mocked(ports.startTurn).mockImplementationOnce(async (request) => {
    clock.jump(-20);
    try {
      await request.authorizeReserved!({
        kind: "turn", turnId: "pending:" + request.threadId, ownsReservation: () => true,
      });
    } catch (error) {
      throw new FactoryDispatchRefused(error);
    }
    throw new Error("Held reservation reached the provider");
  });
  if (phase === "uncertain") vi.mocked(ports.startTurn).mockImplementationOnce(async () => {
    clock.jump(-20);
    throw new Error("Lost provider response");
  });
  async function wake() {
    launch.ports.owner = { ...launch.ports.owner, ...owner() };
    const scheduler = createFactoryAutomaticScheduler(launch.ports);
    scheduler.request();
    await scheduler.drain();
    scheduler.dispose();
  }
  try {
    await wake();
    await wake();
    expect(ports.startTurn).toHaveBeenCalledTimes(phase === "uncertain" || phase === "reservation" ? 1 : 0);
    clock.advance(20);
    await wake();
    expect(launch.errors).toEqual([]);
    expect(ports.startTurn).toHaveBeenCalledTimes(phase === "reservation" ? 2 : 1);
    if (phase === "uncertain") {
      expect(launch.item().run?.failed?.reason).toContain("Lost provider response");
    } else {
      expect(launch.item().run?.failed).toBeUndefined();
      expect(launch.item().run?.running?.turnId).toBe("work-1");
    }
    if (phase === "spend") expect(budget.mock.calls).toEqual([[0]]);
  } finally {
    clock.restore();
  }
});

it("prefers the three repository audit paths and marks only an accepted investigation", async () => {
  const { input, ports, owner } = fixture("prompt");
  const names = ["model-based-bug-hunt", "dst-state-machine-audit", "pwragent-scaling-audit"];
  const paths = names.map(name => "/work/.agents/skills/" + name + "/SKILL.md");
  ports.listSkills = async () => [
    ...FACTORY_PR_LATE_SKILLS.map(name => ({ name })),
    ...names.map((name, i) => ({ name, path: paths[i] })),
  ];
  const mark = ports.mark = vi.fn(async () => {});
  expect(await owner().advance(input)).toMatchObject({ status: "running" });
  const prompt = vi.mocked(ports.startTurn).mock.calls[0]![1].prompt;
  for (const path of paths) expect(prompt).toContain(path);
  expect(mark).toHaveBeenCalledWith(input, "👀", "work-1");
});

it("marks a validated auto-fix verdict even with open findings, never submission", async () => {
  const { input, ports, owner, resume } = fixture();
  const mark = ports.mark = vi.fn(async () => {});
  await owner().advance(input);
  expect(mark).not.toHaveBeenCalled();
  await resume();
  expect(mark).toHaveBeenCalledWith({ ...input, resume: true }, "🚀", "r");
});

it("holds before spend when workflow edits lack upfront design", async () => {
  const { input, ports, owner } = fixture("prompt");
  ports.ux = async () => { throw new Error("Missing upfront design"); };
  expect(await owner().advance(input)).toMatchObject({ status: "blocked", reason: "Missing upfront design" });
  expect(ports.reserveSpend).not.toHaveBeenCalled();
});

function branchFixture() {
  const context = fixture("prompt");
  const { input, ports } = context;
  const cwd = input.worktreePath = join(ports.evidenceDir, "repo");
  mkdirSync(join(cwd, "src"), { recursive: true });
  const git = (...args: string[]) => runIsolatedGitSync(cwd, args).trim();
  git("init", "-b", "topic");
  git("config", "user.name", "Launch test");
  git("config", "user.email", "launch@example.invalid");
  function commit(path: string, text: string) {
    mkdirSync(join(cwd, "src"), { recursive: true });
    writeFileSync(join(cwd, path), text);
    git("add", path);
    git("commit", "-m", "change");
    return input.headOid = git("rev-parse", "HEAD");
  }
  input.baseOid = commit(".gitlab-ci.yml", "before");
  input.item.plan = [];
  ports.equivalent = equivalentLaunchChange;
  ports.mergeBase = target => launchFork(cwd, target);
  ports.inspect = ports.mergeBase;
  return { ...context, cwd, git, commit };
}

it("checks paid owner receipts against Git through split audit and review ranges, rejecting new CI jobs", async () => {
  const { input, ports, owner, resume, commit, git, entry, review } = branchFixture();
  const original = { baseOid: input.baseOid, headOid: commit("src/index.ts", "feature") };
  ports.readTurn = async () => ({ status: "completed", text: report(input.headOid) });
  await owner().advance(input);
  const audit = await resume();
  if (audit.status !== "completed") throw new Error("Audit failed");
  const run = input.item.run = { ...identity, workflowId: "pr-late", done: [audit.evidence], updatedAt: 1, resumedGates: [] };
  const move = () => git("commit-tree", original.baseOid + "^{tree}", "-p", input.baseOid, "-m", "base");
  input.baseOid = move();
  expect(await owner().reuse(input, original)).toBe(true);
  run.done[0] = { ...audit.evidence, baseOid: input.baseOid, sourceRange: original };
  input.step = { kind: "review", id: "review", label: "Review", gate: "auto" };
  input.claimId = "second";
  Object.assign(entry.context!, { workspacePath: input.worktreePath, baseBranch: input.baseOid, headCommit: input.headOid, baseCommit: original.baseOid });
  Object.assign(entry.output!, { findings: [], overall_correctness: "patch is correct" });
  review.items = [];
  review.status = "handled";
  await owner().advance(input);
  const verdict = await resume();
  if (verdict.status !== "completed") throw new Error("Review failed");
  run.done.push(verdict.evidence);
  input.step = { kind: "prompt", id: "investigate", label: "Investigate", gate: "auto" };
  input.baseOid = move();
  expect(await owner().reuse(input, original)).toBe(true);
  review.status = "dismissed";
  await expect(owner().reuse(input, original)).rejects.toThrow();
  review.status = "handled";
  commit(".gitlab-ci.yml", "replace every job");
  expect(await owner().reuse(input, original)).toBe(false);
  expect(ports.reserveSpend).toHaveBeenCalledTimes(2);
});

it("recognizes a clean same-file rebase even with a multi-MiB unrelated upstream patch", async () => {
  const { commit, cwd, git, input } = branchFixture();
  const body = Array.from({ length: 16 }, (_, n) => String(n)).join("\n");
  const baseOid = commit("src/index.ts", body);
  const headOid = commit("src/index.ts", body + "\nbranch");
  git("switch", "-c", "main", baseOid);
  // Both cross-range patches exceed rawDeliveryGit's 1 MiB buffer.
  writeFileSync(join(cwd, "generated.txt"), ("x".repeat(98) + "\n").repeat(28_620));
  git("add", "generated.txt");
  input.baseOid = commit("src/index.ts", "upstream\n" + body);
  git("switch", "topic");
  git("rebase", "main");
  input.headOid = git("rev-parse", "HEAD");
  expect(await equivalentLaunchChange(input, { headOid, baseOid })).toBe(true);
  commit("src/index.ts", "upstream\n" + body + "\n branch");
  expect(await equivalentLaunchChange(input, { headOid, baseOid })).toBe(false);
});

it("requires a planning child for nested workflow filenames", () => {
  expect(uxPath("src/workflow.ts")).toBe(true);
});

function uxFixture() {
  const context = branchFixture();
  const { cwd, input, ports } = context;
  const child = (turnId: string, threadId = "designer") => ({
    turnId, threadId, model: "opus[1m]", reasoningEffort: "high",
    origin: { sourceBackend: identity.backend, sourceThreadId: identity.threadId, taskTitle: "Factory UX design",
      groupingMode: "subthread" as const, seedMode: "clean" as const, createdAt: 10,
      workspace: { mode: "same_workspace" as const, cwd, branch: input.branch,
        git: { kind: "git_worktree" as const, worktreeCreationAvailable: true as const } } },
  });
  const event = (turnId: string, threadId = "designer") => ({
    backend: "claude" as const, threadId, turnId, status: "completed",
  });
  const replies = new Map<string, string>();
  const ux = () => factoryLaunchUx(ports.evidenceDir, async turn => replies.get(turn.turnId));
  ports.ux = target => ux().ux(target);
  async function finish(id: string, design = false, threadId = "designer") {
    const observer = ux();
    observer.accepted(child(id, threadId));
    replies.set(id, (design ? "Design\nFACTORY_UX_DESIGN " : "FACTORY_UX_CLEAR ") + input.headOid);
    await observer.ended(event(id, threadId));
  }
  return { ...context, ux, replies, child, event, finish };
}

it("reconciles a planning receipt after restart and accepts a standalone clearance only from its child", async () => {
  const { ux, input, child, event, replies, commit, finish, owner, ports } = uxFixture();
  ux().accepted(child("design"));
  replies.set("design", "Plan\nFACTORY_UX_DESIGN " + input.headOid);
  await ux().ended(event("design"));
  commit("src/view.tsx", "ui");
  await finish("wrong", false, "unrelated");
  expect(await owner().advance(input)).toMatchObject({ status: "blocked" });
  expect(ports.reserveSpend).not.toHaveBeenCalled();
  await finish("check");
  expect(await ports.ux!(input)).toMatchObject({ designTurnId: "design", reviewTurnId: "check" });
  expect(await owner().advance(input)).toMatchObject({ status: "running" });
  expect(ports.reserveSpend).toHaveBeenCalledOnce();
});

// Oracle: the repository workflow. Claude designs its own UI work, so only an
// explicit required policy asks a Claude thread for a separate design child.
it("requires a design child by backend, policy and changed paths", async () => {
  const { input, commit, ports } = uxFixture();
  const failures: string[] = [];
  for (const [path, ui] of [["src/server.ts", false], ["src/view.tsx", true]] as const) {
    commit(path, "change");
    for (const backend of ["claude", "codex", "acp:kimi"] as const) {
      for (const uxReview of [undefined, "auto", "required", "off"] as const) {
        const step = { id: "investigate", kind: "prompt" as const, gate: "auto" as const, label: "Investigate", uxReview };
        const plan = [{ step, auto: true }] as unknown as FactoryLocalItem["plan"];
        const target = { ...input, backend, item: { ...input.item, backend, plan } };
        const expected = uxReview === "required" || (uxReview !== "off" && ui && backend !== "claude");
        const held = await ports.ux!(target).then(() => false, error => {
          if (!/Missing upfront UX design/.test(String(error))) throw error;
          return true;
        });
        if (held !== expected) failures.push([backend, uxReview ?? "default", path, held ? "held" : "passed"].join(" "));
      }
    }
  }
  expect(failures).toEqual([]);
});

it.each(["claude", "codex"] as const)("leaves an unreceipted design marker to a %s thread only when it designs its own UI", async backend => {
  const { input, commit, ports, owner } = uxFixture();
  const clear = ports.clear = vi.fn(async () => {});
  input.backend = backend;
  commit(backend === "claude" ? "src/view.tsx" : "src/server.ts", "change");
  expect(await owner().advance(input)).toMatchObject({ status: "running" });
  const cleared = clear.mock.calls.some(call => (call as unknown[])[1]?.toString().includes("🔭"));
  expect(cleared).toBe(backend !== "claude");
});

it("accepts automatic UX planning after multiple backend-only commits", async () => {
  const { input, commit, finish, ports } = uxFixture();
  commit("src/server.ts", "server");
  const baseline = commit("src/data.ts", "data");
  await finish("plan", true);
  commit("src/view.tsx", "ui");
  await finish("review");
  expect(await ports.ux!(input)).toMatchObject({ designHeadOid: baseline, reviewTurnId: "review" });
});

it("requires fresh clearance after the same child withdraws its approval on an unchanged HEAD", async () => {
  const { input, commit, finish, ux, child, event, replies, ports } = uxFixture();
  await finish("plan", true);
  commit("src/view.tsx", "ui");
  await finish("first");
  expect(await ports.ux!(input)).toMatchObject({ reviewTurnId: "first" });
  await ux().accepted(child("followup"));
  replies.set("followup", "Unresolved issues");
  await ux().ended(event("followup"));
  await expect(ports.ux!(input)).rejects.toThrow(/Resume Claude child/);
  await finish("confirmed");
  expect(await ports.ux!(input)).toMatchObject({ reviewTurnId: "confirmed" });
});

it("rejects rollback design credit and accepts a new design on a clean baseline", async () => {
  const { input, git, commit, finish, ports, ux, child, replies, event } = uxFixture();
  const built = commit("src/view.tsx", "already implemented");
  git("reset", "--hard", input.baseOid);
  input.headOid = input.baseOid;
  await finish("late", true);
  git("reset", "--hard", built);
  input.headOid = built;
  const old = ux();
  old.accepted(child("retroactive"));
  replies.set("retroactive", "No remaining issues\nFACTORY_UX_CLEAR " + built);
  await old.ended(event("retroactive"));
  await expect(ports.ux!(input)).rejects.toThrow();
  git("reset", "--hard", input.baseOid);
  input.headOid = input.baseOid;
  await finish("fresh", true, "replacement");
  commit("src/view.tsx", "new implementation");
  await finish("verified", false, "replacement");
  expect(await ports.ux!(input)).toMatchObject({ childThreadId: "replacement", designTurnId: "fresh" });
});

it("retains the signed audit while awaiting clearance of a UI fix, then settles it without another charge", async () => {
  const { input, owner, ports, commit, finish, resume } = uxFixture();
  await finish("plan", true);
  commit("src/view.tsx", "ui");
  await finish("review");
  const clear = ports.clear = vi.fn(async () => {});
  expect(await owner().advance(input)).toMatchObject({ status: "running" });
  const tip = commit("src/view.tsx", "fix");
  ports.readTurn = async () => ({ status: "completed", text: report(tip, {
    commits: [tip], regressions: [{ name: "render", red: "hidden", green: "visible" }],
  }) });
  expect(await resume()).toMatchObject({ status: "running", turnId: "work-1" });
  expect(clear).toHaveBeenCalledWith(expect.anything(), ["🔭"]);
  await finish("confirmed");
  expect(await resume()).toMatchObject({ status: "completed", evidence: { ux: { reviewTurnId: "confirmed" } } });
  expect(ports.reserveSpend).toHaveBeenCalledOnce();
});

it("never treats arbitrary modifications to existing CI jobs as previously reviewed work", async () => {
  const { input, commit } = branchFixture();
  const original = { baseOid: input.baseOid, headOid: commit("src/index.ts", "feature") };
  commit(".gitlab-ci.yml", "replace jobs");
  expect(await equivalentLaunchChange(input, original)).toBe(false);
});

it("recovers an early completion and retries a temporarily unreadable clearance", async () => {
  const { input, commit, ux, child, event, replies } = uxFixture();
  const observer = ux();
  replies.set("design", "Plan\nFACTORY_UX_DESIGN " + input.baseOid);
  await observer.ended(event("design"));
  await observer.accepted(child("design"));
  commit("src/workflow.ts", "feature");
  await observer.accepted(child("review"));
  await observer.ended(event("review"));
  replies.set("review", "FACTORY_UX_CLEAR " + input.headOid);
  expect(await ux().ux(input)).toMatchObject({ designTurnId: "design", reviewTurnId: "review" });
});

it("keeps a verified review repair waiting for UX without another review or another repair", async () => {
  const { input, entry, review, owner, resume, ports } = fixture();
  const clear = ports.clear = vi.fn(async () => {});
  let ready = true;
  ports.ux = async () => {
    if (!ready) throw new Error("Resume the same UX child");
    return { childThreadId: "ux", designTurnId: "d", reviewTurnId: "u", designHeadOid: baseOid, reviewHeadOid: input.headOid };
  };
  await owner().advance(input);
  await resume();
  review.status = "handled";
  review.items[0]!.status = "addressed";
  review.items[0]!.resolution = { actor: "agent", at: 1, note: "Fixed" };
  input.headOid = review.fixedThroughCommit = fixed;
  ports.readTurn = async () => ({ status: "completed", text: report(fixed, {
    commits: [fixed], regressions: [{ name: "sort", red: "unstable", green: "stable" }], verified: ["finding"],
  }) });
  ready = false;
  expect(await resume()).toMatchObject({ status: "running", turnId: "work-1", uxHold: "Resume the same UX child" });
  expect(clear).toHaveBeenLastCalledWith(expect.anything(), ["🔭"]);
  ready = true;
  const result = await resume();
  if (result.status !== "completed") throw new Error("Missing review settlement");
  expect(result.evidence.turnId).toBe(entry.turn?.id);
  expect(ports.reserveSpend).toHaveBeenCalledTimes(2);
  input.item.run = { done: [result.evidence] } as FactoryWorkflowRun;
  ready = false;
  clear.mockClear();
  await expect(owner().validate(input)).rejects.toThrow("Resume the same UX child");
  expect(clear).toHaveBeenCalledWith(input, ["🔭"]);
});

it("pins the planning baseline at completion even if Claude replay becomes readable after implementation", async () => {
  const { input, commit, ux, child, event, replies, finish } = uxFixture();
  const observer = ux();
  await observer.accepted(child("design"));
  await observer.ended(event("design"));
  commit("src/workflow.ts", "feature");
  replies.set("design", "Design\nFACTORY_UX_DESIGN " + input.baseOid);
  await expect(ux().ux(input)).rejects.toThrow(/Resume Claude child/);
  await finish("clear");
  expect(await ux().ux(input)).toMatchObject({ designHeadOid: input.baseOid, reviewHeadOid: input.headOid });
});

// Drive the real policy, dispatch journal and spend ledger across a restart.
// Only the evidence that disappears between claim and repair varies.
it.each([
  "observe", "authorize", "select", "reserve", "pin", "missing", "identity", "overage", "grant", "cap",
  "overage-select", "overage-reserve", "grant-reserve", "identity-reserve",
] as const)(
  "keeps paid review receipts only for a quota-only hold at %s", async boundary => {
    vi.stubEnv(SQLITE_WRITE_METRICS_ENV, "1");
    const { ports: reviewPorts, review, entry } = fixture();
    const { setup, item, ports, checkout, git, errors, projectKey } = automaticFixture();
    const db = StateDb.open(join(reviewPorts.evidenceDir, "owner.db"));
    try {
      const spend = new SqliteFactoryLaunchSpendStore(db);
      ports.store = new SqliteFactoryWorkflowRunStore(db);
      checkout.headOid = headOid;
      git.baseTipCommit = baseOid;
      review.threadId = item().threadId;
      entry.reviewer = { backend: "codex", model: "gpt-6.3-astra", reasoningEffort: "high" };
      entry.context!.workspacePath = checkout.worktreePath;
      reviewPorts.startReview = vi.fn(async input => ({
        backend: input.backend, threadId: input.threadId, turnId: "r", reviewThreadId: "child",
      }));
      const backend = (lost: boolean) => ({
        kind: "codex", available: true, capabilities: { startTurn: true, reviewRunner: true },
        account: { type: "chatgpt", planType: "pro", accountId: lost && boundary.startsWith("identity") ? "other" : "one" },
        launchpadOptions: { models: [{ id: "gpt-6" }, { id: "gpt-6.3-astra", supportsReasoning: true, reasoningEfforts: ["high"] }] },
        rateLimits: [
          ...(lost && boundary === "missing" ? [] : [{ name: "5-hour", usedPercent: lost ? 100 : 40 }]),
          { name: "Extra usage", limitId: "extra_usage", usedPercent: lost && boundary.startsWith("overage") ? 5 : 0 },
        ],
      } as BackendSummary);
      setup.automation.models = { investigation: "gpt-6", review: "gpt-6.3-astra", repair: "gpt-6", decision: "jev-latest" };
      setup.automation.codingBudgetMode = "unlimited";
      delete setup.automation.turnMaxUsd;
      const snapshot = (lost: boolean) => {
        const live = structuredClone(setup);
        live.plan = factoryModelPlan(live.automation.models, [backend(lost)], { model: "jev-latest", accountRevision: "decision" });
        const sub = live.plan.subscriptionCoding!;
        live.codingBudget = { mode: "unlimited", effectiveUnlimited: sub.eligible, holdReason: sub.reason };
        if (lost && boundary.startsWith("grant")) live.eligibleThreadRefs = [];
        return live;
      };
      setup.assignment.attestedPlanDigest = snapshot(false).plan.digest;
      let interrupted = false;
      const authority = factoryLaunchAuthority({
        store: spend, leaseHeld: () => true, primaryRepository: async () => undefined,
        readSetup: async () => snapshot(interrupted && (boundary.endsWith("reserve") || boundary === "cap")),
        currentExplicitLimitUsd: () => interrupted && boundary === "cap" ? 1 : undefined,
      });
      let repairReserved = false;
      reviewPorts.reserveSpend = async request => {
        const settle = await authority.reserveSpend(request);
        repairReserved = request.kind === "repair";
        return settle;
      };
      reviewPorts.select = (input, role, authorize) => selectFactoryCoding({
        ...input, role, stepKind: "review", threadRef: input.item.threadRef, unlimitedCoding: true,
      }, {
        listBackends: async () => ({ backends: [backend(interrupted && (boundary.endsWith("select")
          || (boundary === "pin" && repairReserved)))], fetchedAt: 0 }),
        factoryClaudeAccount: () => undefined, factoryReviewerSupported: () => true,
        codexThreadProvider: () => undefined, factoryUsageWindows: () => [],
      }, () => [], Date.now, authorize);
      const complete = ports.owner.advance;
      let claimed = false;
      ports.owner.readSetup = async () => snapshot(interrupted && (boundary === "observe"
        || (claimed && ["authorize", "identity", "overage", "grant", "missing"].includes(boundary))));
      ports.owner.advance = async input => {
        if (input.step.kind !== "review") return complete(input);
        claimed = true;
        try { return await createFactoryLaunchReview(reviewPorts).advance(input); }
        finally { claimed = false; }
      };
      const observe = async () => {
        const scheduler = createFactoryAutomaticScheduler(ports);
        scheduler.request();
        await scheduler.drain();
        scheduler.dispose();
        expect(errors).toEqual([]);
      };
      const charges = () => {
        const day = Math.floor(Date.now() / 86_400_000);
        return spend.charges(projectKey, day, day).turns.length;
      };
      await observe();
      const paid = item().run?.running;
      expect(paid?.turnId).toBe("r");
      interrupted = true;
      const { writes } = await measureSqliteWrites(observe);
      expect(reviewPorts.startTurn).not.toHaveBeenCalled();
      expect(charges()).toBe(1);
      if (["identity", "overage", "grant", "cap"].some(cause => boundary.startsWith(cause))) {
        expect(item().run?.failed?.stepId).toBe("review");
        return;
      }
      expect(item().run?.failed).toBeUndefined();
      expect(item().run?.running).toMatchObject(paid!);
      expect(item().disposition.pill).toBe("Plan quota");
      expect(item().run?.log?.at(-1)?.detail).toMatch(/quota/i);
      if (boundary === "pin" || boundary === "authorize") expectSqliteWriteBudget({
        scenario: "factory-launch-quota-" + boundary,
        note: boundary === "pin" ? "Reserve, return one provably unsent subscription slot and record the quota hold."
          : "Record one quota wait on a paid claim.",
        writes,
      });
      if (boundary !== "pin") {
        const repeated = await measureSqliteWrites(observe);
        expect(repeated.writes.commits).toBe(0);
      }
      interrupted = false;
      await observe();
      expect(item().run?.running).toMatchObject({ claim: paid!.claim, turnId: "work-1" });
      expect(item().run?.running?.quotaHold).toBeUndefined();
      expect(reviewPorts.startReview).toHaveBeenCalledOnce();
      expect(reviewPorts.startTurn).toHaveBeenCalledOnce();
      expect(charges()).toBe(2);
    } finally {
      db.close();
      vi.unstubAllEnvs();
    }
  },
);

it("retains verified investigation proof across a quota wait beyond transcript retention", async () => {
  const { ports, input, owner, resume } = fixture("prompt");
  await owner().advance(input);
  input.authorize = async () => { throw FactoryLaunchHeld.quota(); };
  expect(await resume()).toMatchObject({ status: "deferred", quotaOnly: true });
  input.item.run = {
    ...identity, workflowId: "pr-late", done: [], resumedGates: [], updatedAt: 1,
    running: { stepId: input.step.id, startedAt: 1, turnId: "work-1", quotaHold: "Waiting" },
  };
  ports.readTurn = async () => { throw new Error("Expired transcript"); };
  input.authorize = async () => {};
  expect(await resume()).toMatchObject({ status: "completed", evidence: { turnId: "work-1" } });
  expect(ports.reserveSpend).toHaveBeenCalledOnce();
  expect(ports.startTurn).toHaveBeenCalledOnce();
});

it.each([false, true])("resumes an unsent quota claim only on its approved range (moved=%s)", async moved => {
  const { ports, item, checkout, errors } = automaticFixture();
  let held = true;
  const starts: FactoryLaunchInput[] = [];
  ports.owner.advance = async input => {
    if (input.reconcileOnly) return { status: "blocked", reason: "Unsent" };
    if (held) return { status: "deferred", reason: "Quota", quotaOnly: true };
    await input.authorize();
    starts.push(input);
    return { status: "running", turnId: "new" };
  };
  const scheduler = createFactoryAutomaticScheduler(ports);
  scheduler.request();
  await scheduler.drain();
  const claim = item().run?.running?.claim;
  expect(claim).toBeDefined();
  expect(item().disposition.pill).toBe("Plan quota");
  held = false;
  if (moved) checkout.headOid = fixed;
  scheduler.request();
  await scheduler.drain();
  scheduler.dispose();
  expect(errors).toEqual([]);
  expect(starts).toHaveLength(1);
  expect(starts[0]!.claimId === claim!.claimId).toBe(!moved);
  expect(starts[0]!.headOid).toBe(checkout.headOid);
});

it("never treats conflicting overage evidence as a quota-only wait", () => {
  for (const usedPercent of [100, 25]) {
    const plan = factoryModelPlan({
      investigation: "opus", repair: "opus", review: "gpt-6", decision: "jev-latest",
    }, [{
      kind: "claude", available: true, account: { accountId: "account", planType: "max" },
      launchpadOptions: { models: [{ id: "opus" }] },
      rateLimits: [{ name: "5-hour", usedPercent }, { name: "Extra usage", usedPercent: 0 }],
      claudeExtraUsage: { enabled: true, usedCredits: 2 },
    }, {
      kind: "codex", available: true, account: { type: "chatgpt", accountId: "one", planType: "pro" },
      launchpadOptions: { models: [{ id: "gpt-6" }] },
      rateLimits: [{ name: "5-hour", usedPercent: 100 }, { name: "Extra usage", usedPercent: 0 }],
    }] as Parameters<typeof factoryModelPlan>[1], { model: "jev-latest", accountRevision: "decision" });
    expect(plan.holds).toEqual([]);
    expect(plan.subscriptionCoding?.eligible).toBe(false);
    expect(plan.subscriptionCoding?.quotaOnly).toBeUndefined();
  }
});
