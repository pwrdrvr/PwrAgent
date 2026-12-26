import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, expect, it, vi } from "vitest";
import type { AppServerThreadReviewEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { ThreadReview } from "@pwragent/shared/contracts/thread-reviews";
import { FACTORY_PR_LATE_SKILLS, factoryHoldReason } from "@pwragent/shared/factory-workflow";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { launchApproval } from "../../renderer/src/features/factory/factory-launch-policy";
import { createFactoryAutomaticScheduler, type FactoryLaunchInput } from "../factory-automatic-scheduler";
import { reserveFactoryLaunchControl } from "../factory/factory-launch-controls";
import { createFactoryLaunchReview } from "../factory/factory-launch-review";
import { createFactoryStoppedTurns } from "../factory/factory-stopped-turns";
import type { LaunchReviewPorts } from "../factory/factory-launch-review-ports";
import { factoryLaunchSpend } from "../factory/factory-launch-spend";
import { createSimulatedClock } from "./helpers/dst-kit";
import { automaticFixture } from "./helpers/factory-automatic-fixture";
import { openInMemoryStateDb } from "./sqlite-test-utils";

// The journal's file order matters here. Forcing each write to disk only slows the search.
vi.mock("node:fs", async (load) => {
  const fs = await load<typeof import("node:fs")>();
  return { ...fs, writeFileSync: ((path, data, options) =>
    fs.writeFileSync(path, data, options && typeof options === "object" ? { ...options, flush: false } : options)) as typeof fs.writeFileSync };
});

const DAY = 86_400_000;
const TURN_USD = 2;
const db = openInMemoryStateDb();
const root = mkdtempSync(join(tmpdir(), "factory-progress-"));
let trial = 0;
afterAll(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

type Outcome = "completed" | "interrupted";
type Op =
  | { kind: "wake" | "resume" | "hold" | "retry" | "restart" | "base" | "models" | "commit" | "chat" }
  /** Without `callback` the event is lost. With `lag`, the thread's history lacks the status until time passes. */
  | { kind: "finish"; outcome: Outcome; callback: boolean; lag?: boolean }
  | { kind: "advance"; hours: number }
  | { kind: "limit"; usd: number };
/** `settle` is how many pending awaits finish before the next operation arrives. */
type Step = Op & { settle: number };
/** `turns` completes that many turns undisturbed first, so repairs and verification are searched as hard as the start. */
interface Scenario { turns: number; findings: boolean; lostReply: number; limit: number; steps: Step[];
  /** After a stopped turn of their own, the operator starts the step. Otherwise they finish another turn. */
  click: boolean }

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.constant<Op>({ kind: "wake" }) },
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("finish" as const),
    outcome: fc.constantFrom<Outcome>("completed", "completed", "completed", "interrupted"), callback: fc.boolean(), lag: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("advance" as const), hours: fc.constantFrom(1, 12, 24) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("limit" as const), usd: fc.constantFrom(1, 2, 4, 20) }) },
  { weight: 2, arbitrary: fc.constant<Op>({ kind: "chat" }) },
  { weight: 3, arbitrary: fc.constantFrom<Op>({ kind: "resume" }, { kind: "hold" }, { kind: "retry" }, { kind: "restart" },
    { kind: "base" }, { kind: "models" }, { kind: "commit" }) },
);
const scenario: fc.Arbitrary<Scenario> = fc.record({
  turns: fc.constantFrom(0, 0, 1, 2, 3), findings: fc.boolean(), lostReply: fc.constantFrom(-1, -1, 0, 1, 2), limit: fc.constantFrom(1, 2, 4, 20),
  click: fc.boolean(),
  steps: fc.array(fc.tuple(op, fc.integer({ min: 0, max: 40 })).map(([value, settle]) => ({ ...value, settle })),
    { minLength: 1, maxLength: 24, size: "max" }),
});

/** Real scheduler, stopped-turn rules, launch adapter, journal files, ledger and operator controls. Only the provider and Git are simulated. */
async function replay({ turns: warm, findings, lostReply, limit, steps, click }: Scenario) {
  const id = ++trial;
  const clock = createSimulatedClock(1_700_000_000_000);
  const fixture = automaticFixture("auto_ready", "directory:/test/progress-" + id);
  const { ports, setup, item, checkout, review, activity, projectKey, identity, errors } = fixture;
  ports.now = clock.now;
  ports.confirm = async (observed, selected) => {
    await pause();
    const [latestTurnId, latest] = [...turns].findLast(([, turn]) => turn.role !== "review") ?? [];
    const { failed, ready } = stoppedTurns.decide("owner", observed.run, selected, {
      working: latest?.status === "in_progress",
      ...(latest?.lag ? {} : { latestTurnId, latestStatus: latest?.status ?? "completed" }),
    });
    // A claim without a recorded turn can't tell whose turn stopped.
    if (failed) {
      excused = true;
      return failed;
    }
    if (!ready) throw new Error("The thread isn't ready.");
    const { resume } = selected;
    // The owner reads Git and the thread again before it sends anything.
    if (observed.headOid !== checkout.headOid || observed.git.baseTipCommit !== fixture.git.baseTipCommit) {
      if (resume) return { status: "blocked", reason: "The checkout changed." };
      throw new Error("The checkout changed.");
    }
  };
  ports.failed = (error) => { if (!/The checkout changed|thread isn't ready/.test(String(error))) errors.push(error); };
  ports.ready = () => !live().some((turn) => turn.role === "operator");
  ports.ownsClaim = () => true;
  ports.acceptStoppedTurn = (_item, turnId) => stoppedTurns.accept("owner", turnId);
  Object.defineProperty(activity, "stoppedTurn", { enumerable: true, get: () => stoppedTurns.waiting("owner") });
  ports.discover = async () => [{ ...item(), lastActivityAt: turnEvents }];
  setup.automation.turnMaxUsd = TURN_USD;
  setup.automation.models = { investigation: "gpt-6", review: "gpt-6", repair: "gpt-6" };
  setup.automation.spendUsd = limit;

  // Every await in the ports parks here until the scenario releases it.
  const parked: (() => void)[] = [];
  const pause = () => new Promise<void>((resolve) => parked.push(resolve));
  const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

  const store = new SqliteFactoryLaunchSpendStore(db);
  const ledger = factoryLaunchSpend(store, async () => {
    await pause();
    return { spendUsd: setup.automation.spendUsd, planDigest: setup.plan.digest };
  }, clock.now);
  let refusedDay: number | undefined;
  let head = 0;
  let bases = 0;
  const turns = new Map<string, { role: "investigation" | "review" | "repair" | "operator"; headOid: string; baseOid: string;
    status: string; text: string; review?: ThreadReview; lag?: boolean }>();
  /** The latest turn when the operator last pressed a button. */
  let seen: string | undefined;
  let stoppedTurns = createFactoryStoppedTurns();
  let turnEvents = 0;
  const started: string[] = [];
  const violations: unknown[] = [];
  let paid = 0;
  /** Something a person must judge happened: a stopped turn, a lost reply, or an interrupted dispatch. */
  let excused = false;
  /** Claimed in the journal, with no confirmed turn yet. */
  let pending = false;
  const reviews = new Map<string, { entry: AppServerThreadReviewEntry; review: ThreadReview }>();
  const live = () => [...turns.values()].filter((turn) => turn.status === "in_progress");
  const begin = async (key: string, role: "investigation" | "review" | "repair", { headOid, baseOid }: FactoryLaunchInput, repaired?: ThreadReview) => {
    try {
      // Nothing runs unpaid, and two turns never share the checkout.
      expect(started).not.toContain(key);
      expect(started.length).toBeLessThan(paid);
      expect(live()).toEqual([]);
      const [last, before] = [...turns].findLast(([, turn]) => turn.role !== "review") ?? [];
      if (before?.status === "interrupted") expect(seen).toBe(last);
      expect(item().run?.heldUntil ?? 0).toBeLessThanOrEqual(clock.now());
    } catch (error) {
      // The adapter would report this as a failed dispatch.
      violations.push(error);
      throw error;
    }
    const lost = started.push(key) - 1 === lostReply;
    const turnId = `${role}-${started.length}`;
    turns.set(turnId, { role, headOid, baseOid, status: "in_progress", text: "", ...(repaired ? { review: repaired } : {}) });
    if (role === "review") review.status = "running";
    else activity.agentRunning = true;
    await pause();
    pending = false;
    if (lost) {
      excused = true;
      throw new Error("Lost reply");
    }
    return turnId;
  };
  const technique = { command: "run", result: "passed" };
  const launchPorts: LaunchReviewPorts = {
    evidenceDir: join(root, String(id)),
    async inspect() { await pause(); return "c".repeat(40); },
    maxTurnUsd: (input) => input.automation.turnMaxUsd,
    listSkills: async () => FACTORY_PR_LATE_SKILLS.map((name) => ({ name })),
    savedPrompt: () => "Investigate",
    async verifySignedRange() { await pause(); },
    async reserveSpend(request) {
      const day = Math.floor(clock.now() / DAY);
      pending = true;
      try {
        const settle = await ledger.reserveSpend(request);
        paid++;
        expect(store.used(projectKey, Math.floor(clock.now() / DAY))).toBeLessThanOrEqual(setup.automation.spendUsd * 1e6);
        return async (usd) => { if (!usd) { paid--; pending = false; } await settle(usd); };
      } catch (error) {
        refusedDay = Math.max(day, Math.floor(clock.now() / DAY));
        await pause();
        pending = false;
        throw error;
      }
    },
    async startTurn(input, { id: key, repair }) {
      return { turnId: await begin(key, repair ? "repair" : "investigation", input, repair) };
    },
    async startReview(input) {
      const turnId = await begin(input.claimId, "review", input);
      return { backend: input.backend, threadId: input.threadId, turnId, reviewThreadId: "reviewer-" + turnId };
    },
    active: (_input, attempt) => turns.get(attempt.turnId)?.status === "in_progress",
    async reviewEnded(_input, attempt) { return turns.get(attempt.turnId)?.status !== "in_progress"; },
    async readTurn(_input, attempt) { await pause(); return turns.get(attempt.turnId); },
    async readReview(_input, attempt) { await pause(); return reviews.get(attempt.turnId); },
  };
  function finish(outcome: Outcome, callback: boolean, lag = false) {
    const [turnId, turn] = [...turns].find(([, value]) => value.status === "in_progress") ?? [];
    if (!turnId || !turn) return;
    turn.status = outcome;
    if (turn.role !== "review") {
      turnEvents++;
      turn.lag = lag;
      if (callback) stoppedTurns.observe("owner", turnId, outcome);
    }
    if (turn.role === "operator") {
      // Stopping their own turn fails nothing of Factory's.
      activity.agentRunning = false;
      return;
    }
    if (outcome === "interrupted") excused = true;
    if (turn.role === "review") {
      review.status = "none";
      if (outcome === "completed") {
        const sourceKey = `managed-review:${turnId}:result`;
        const open = findings ? [{ id: "bug", status: "open" as const, title: "Bug", createdAt: 0, updatedAt: 0 }] : [];
        reviews.set(turnId, {
          review: { ...identity, origin: "automatic", id: "finding-" + turnId, sourceKey, title: "Review",
            status: findings ? "open" : "handled", createdAt: 0, updatedAt: 0, items: open } as ThreadReview,
          entry: { type: "review", id: sourceKey, review: "Review", turn: { id: turnId, status: "completed" },
            reviewer: { backend: "codex", model: "gpt-6", reasoningEffort: "high" },
            context: { workspacePath: checkout.worktreePath, gitBranch: checkout.branch, baseBranch: turn.baseOid,
              headCommit: turn.headOid, baseCommit: "c".repeat(40) },
            output: { overall_correctness: findings ? "patch is incorrect" : "patch is correct", overall_explanation: "",
              findings: open.map(() => ({})) } } as unknown as AppServerThreadReviewEntry,
        });
      }
    } else {
      activity.agentRunning = false;
      const commits: string[] = [];
      if (turn.role === "repair" && outcome === "completed") {
        checkout.headOid = (++head).toString(16).padStart(40, "0");
        commits.push(checkout.headOid);
        const repaired = turn.review!;
        repaired.status = "handled";
        repaired.fixedThroughCommit = checkout.headOid;
        repaired.resolution = { actor: "agent", at: clock.now(), note: "Fixed" };
        repaired.fixedThroughAt = repaired.updatedAt = clock.now();
        for (const row of repaired.items) Object.assign(row, { status: "addressed", resolution: repaired.resolution });
      }
      turn.text = "FACTORY_EVIDENCE " + JSON.stringify({ model: technique, simulation: technique, scaling: technique, commits,
        regressions: commits.map(() => ({ name: "bug", red: "1", green: "0" })),
        verified: turn.review?.items.map((row) => row.id) ?? [], headOid: checkout.headOid });
    }
    if (callback) adapter.onTerminal({ ...identity, turnId, status: outcome });
  }

  const complete = ports.owner.advance;
  /** Verify runs checks between two authorizations. Refresh and publication stop for a person if either fails. */
  const local = async (input: FactoryLaunchInput) => {
    try {
      await input.authorize();
      await pause();
      return await complete(input);
    } catch (error) {
      if (input.step.kind !== "verify") excused = true;
      return { status: "blocked" as const, reason: error instanceof Error ? error.message : "" };
    }
  };
  let adapter = createFactoryLaunchReview(launchPorts);
  ports.owner = {
    readSetup: async () => { const value = structuredClone(setup); await pause(); return value; },
    onTerminal: () => {},
    advance: (input) => input.step.kind === "prompt" || input.step.kind === "review" ? adapter.advance(input) : local(input),
  };
  let scheduler = createFactoryAutomaticScheduler(ports);
  const actions: Promise<unknown>[] = [];
  const release = async (count: number) => {
    for (let step = 0; step < count && parked.length; step++) {
      parked.shift()!();
      await tick();
      check();
    }
  };
  const drain = async () => {
    for (let step = 0; step < 400; step++) {
      await tick();
      if (!parked.length) return;
      await release(1);
    }
    throw new Error("Factory never settled");
  };
  const control = (override: "hold" | "release_hold") => {
    const run = ports.store.get(identity.backend, identity.threadId);
    const change = reserveFactoryLaunchControl(item(), { ...identity, projectKey, stepId: "review", override }, ports.store);
    change.saveWorkflowRun({
      ...(run ?? { ...identity, workflowId: "pr-late", done: [], resumedGates: [], updatedAt: 0 }),
      heldUntil: override === "hold" ? clock.now() + DAY : undefined,
      log: [...(run?.log ?? []), { stepId: "review", stepLabel: "Autopilot", event: "note", at: clock.now() }],
    });
    change.finish();
  };
  const catchUp = () => { for (const turn of turns.values()) turn.lag = false; };
  const chat = () => {
    if (item().agentRunning) return;
    // Taking over the thread mid-step stops the step for a person. A review runs in its own thread.
    if (pending || (item().run?.running && !live().length)) excused = true;
    turns.set("operator-" + turns.size, { role: "operator", headOid: checkout.headOid, baseOid: "", status: "in_progress", text: "" });
    activity.agentRunning = true;
  };
  const retry = () => {
    const consent = launchApproval(item());
    if (consent) seen = [...turns].findLast(([, turn]) => turn.role !== "review")?.[0];
    if (consent) actions.push(scheduler.approve({ ...identity, projectKey, ...consent.request }).catch((error: unknown) => error));
    return consent;
  };
  function check() {
    const { run, plan } = item();
    expect(errors).toEqual([]);
    expect(violations).toEqual([]);
    // A failure at an earlier base or model plan no longer stops the branch.
    if (run?.failed && plan.some((entry) => entry.status === "blocked")) expect({ reason: run.failed.reason, excused }).toEqual({ reason: run.failed.reason, excused: true });
    // Factory's own hold ends with the day whose budget ran out.
    if (run?.heldUntil && run.heldUntil > clock.now() && factoryHoldReason(run)) expect(run.heldUntil).toBeLessThanOrEqual((refusedDay! + 1) * DAY);
  }

  try {
    if (warm) setup.automation.spendUsd = 20;
    for (let turn = 0; turn < warm; turn++) {
      scheduler.request();
      await drain();
      finish("completed", true);
    }
    setup.automation.spendUsd = limit;
    for (const step of steps) {
      // A restart can't tell whether a claimed dispatch went out. The ledger refuses a claim made for other models.
      if (pending && step.kind === "restart" || step.kind === "models" && item().run?.running) excused = true;
      if (step.kind === "wake") scheduler.request();
      else if (step.kind === "finish") finish(step.outcome, step.callback, step.lag);
      else if (step.kind === "advance") { clock.advance(step.hours * 3_600_000); catchUp(); }
      else if (step.kind === "limit") { setup.automation.spendUsd = step.usd; setup.revision += "+"; }
      else if (step.kind === "hold") control("hold");
      else if (step.kind === "resume") control("release_hold");
      else if (step.kind === "retry") retry();
      else if (step.kind === "chat") chat();
      else if (step.kind === "base") fixture.git.baseTipCommit = (++bases).toString(16).padStart(40, "d");
      else if (step.kind === "commit") {
        // Someone else's commit voids the evidence of the step in progress.
        if (item().run?.running) excused = true;
        if (!live().length) checkout.headOid = (++head).toString(16).padStart(40, "0");
      } else if (step.kind === "models") {
        setup.plan.digest = setup.assignment.attestedPlanDigest = "plan-" + ++bases;
        setup.revision += "+";
      }
      else {
        // The old process and everything it was waiting for are gone.
        scheduler.dispose();
        parked.length = 0;
        actions.length = 0;
        pending = false;
        stoppedTurns = createFactoryStoppedTurns();
        adapter = createFactoryLaunchReview(launchPorts);
        scheduler = createFactoryAutomaticScheduler(ports);
      }
      await tick();
      check();
      await release(step.settle);
    }
    await drain();
    // Whatever happened, the buttons on offer now finish the branch.
    catchUp();
    setup.automation.spendUsd = 100;
    setup.revision += "+";
    const done = () => item().run?.done.some((row) => row.stepId === "open_pr");
    for (let round = 0; round < 40 && !done(); round++) {
      finish("completed", true);
      const run = item().run;
      if (run?.heldUntil && run.heldUntil > clock.now()) control("release_hold");
      else if (item().disposition.stoppedTurn && !click) {
        chat();
        finish("completed", true);
      } else if (run?.failed || item().disposition.stoppedTurn) retry();
      // A thread has a daily turn ceiling that no button lifts.
      if (round % 8 === 7) clock.advance(DAY);
      scheduler.request();
      await drain();
    }
    expect({ done: done(), run: done() ? undefined : item().run }).toEqual({ done: true, run: undefined });
    await Promise.all(actions);
  } finally {
    scheduler.dispose();
    for (const resolve of parked.splice(0)) resolve();
    clock.restore();
  }
}

const wake = (settle: number): Step => ({ kind: "wake", settle });
const at = (kind: "resume" | "hold" | "restart" | "base" | "models" | "commit" | "chat" | "retry"): Step => ({ kind, settle: 0 });
const save = (usd: number): Step => ({ kind: "limit", usd, settle: 0 });
const finish = (outcome: Outcome, settle = 0): Step => ({ kind: "finish", outcome, callback: false, settle });
// Each stopped the branch, or discarded paid work, before its fix.
it.each<[string, Partial<Scenario> & { steps: Step[] }]>([
  ["pausing while a turn is being sent", { limit: 2, steps: [wake(2), at("hold")] }],
  ["pressing Resume while a turn is being sent", { limit: 4, steps: [wake(5), at("resume")] }],
  ["pausing after a turn was paid for", { limit: 2, steps: [wake(5), at("hold"), finish("completed")] }],
  ["saving a setting while a turn is being sent", { limit: 1, steps: [wake(0), save(1), wake(0)] }],
  ["saving a setting while a finished turn is recorded", { turns: 1, limit: 1, steps: [wake(0), save(1), wake(5), at("resume")] }],
  ["saving a setting during verification", { turns: 2, limit: 1, steps: [wake(13), save(1), wake(0)] }],
  ["changing models before a claimed turn is paid for", { limit: 1, steps: [wake(2), at("models"), at("resume")] }],
  ["changing models while the ledger decides", { limit: 1, steps: [wake(3), at("models"), at("resume"), wake(0)] }],
  ["restarting while a turn is being sent, then a new base", { steps: [wake(5), at("restart"), at("base")] }],
  ["a new commit after an interrupted turn", { limit: 4, steps: [wake(40), finish("interrupted", 1), wake(40), at("commit"), wake(40)] }],
  ["an interrupted turn at a step that passed on an older base", { turns: 1, steps: [at("base"), wake(40), wake(40), finish("interrupted")] }],
  ["the operator stops their own turn, then starts the step", { steps: [at("chat"), finish("interrupted"), wake(40)] }],
  ["the operator stops their own turn, then finishes another", { click: false, steps: [at("chat"), finish("interrupted"), wake(40)] }],
  ["a restart hides the operator's stopped turn", { turns: 1, steps: [at("chat"), finish("interrupted"), at("restart"), wake(40)] }],
  ["the operator stops their own turn while a review runs", { turns: 1, findings: true,
    steps: [wake(40), at("chat"), finish("completed"), finish("interrupted"), wake(40)] }],
  ["the operator stops their own turn while the PR opens", { turns: 3, findings: true, click: false,
    steps: [wake(21), finish("completed", 3), at("chat"), finish("interrupted"), wake(0)] }],
  ["the operator stops their own turn while a retried review runs", { turns: 1, findings: true,
    steps: [wake(40), finish("interrupted"), wake(40), { ...at("retry"), settle: 40 }, at("chat"), finish("completed"), finish("interrupted"), wake(40)] }],
  ["a restart during a step started after a stopped turn",
    { turns: 2, steps: [at("chat"), finish("interrupted"), { ...at("retry"), settle: 6 }, at("restart"), wake(40)] }],
])("finishes the branch after %s", (_name, scenario) => replay({ turns: 0, click: true, findings: false, lostReply: -1, limit: 20, ...scenario }));

it("always leaves a branch a way forward, and never overspends or runs a turn twice", async () => {
  // SQLite tests get five runs in CI. Raise this locally: 2,500 take about 30 seconds.
  await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
});
