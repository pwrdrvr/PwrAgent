import { mkdtempSync, rmSync } from "node:fs";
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
import { createFactoryAutomaticScheduler, type FactoryLaunchInput } from "../factory-automatic-scheduler";
import { createFactoryLaunchReview } from "../factory/factory-launch-review";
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
