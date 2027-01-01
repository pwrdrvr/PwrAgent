import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import {
  BUILTIN_FACTORY_WORKFLOWS, BUILTIN_PR_LATE_WORKFLOW_ID, deriveLocalPrePrPlan, disposeLocalThread,
  factoryDailyLimitReason, resolveFactoryProjectAutomation, type FactoryDailyLimitReached, type FactoryLocalItem,
  type FactoryProjectAutomation, type FactoryWorkflowRun,
} from "@pwragent/shared/factory-workflow";
import { SqliteFactoryWorkflowRunStore } from "@pwragent/sqlite-storage/factory-workflow-run-store";
import { createFactoryAgentToolsHandler } from "../factory/factory-agent-tools-service";
import { reserveFactoryLaunchControl } from "../factory/factory-launch-controls";
import { budgetMachine, DAY, HOUR, projectKey, T0, threadRef, type BudgetMachine, type BudgetSettings } from "./helpers/factory-budget-machine";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const cleanups: (() => void)[] = [];
afterEach(() => { vi.useRealTimers(); while (cleanups.length) cleanups.pop()!(); });

const TURN_USD = 35;
const MIDNIGHT = (Math.floor(T0 / DAY) + 1) * DAY;
const head = "a".repeat(40);
const base = "b".repeat(40);
const late = BUILTIN_FACTORY_WORKFLOWS.find((workflow) => workflow.id === BUILTIN_PR_LATE_WORKFLOW_ID)!;
const policy500 = "---\nautopilot:\n  daily_spend_usd: 500\n---\n";
const live: FactoryProjectAutomation = {
  ...resolveFactoryProjectAutomation(), mode: "live", spendUsd: 500, turnMaxUsd: TURN_USD,
};

/** Investigate on one branch, refused by the $60 default after another branch reserved $35. */
async function heldInvestigation(options: BudgetSettings = {}) {
  const settings: BudgetSettings = { setupUsd: 500, ...options };
  const m = budgetMachine(openInMemoryStateDb(), settings);
  cleanups.push(() => m.db.close());
  await m.reserve("other", TURN_USD);
  const refused = await m.reserve("investigate", TURN_USD, "pwr-1044").then(() => undefined, (error) => error as FactoryDailyLimitReached);
  expect(refused).toMatchObject({ refusal: { needUsd: 35, remainingUsd: 25, limitUsd: 60, source: "default" } });
  const store = new SqliteFactoryWorkflowRunStore(m.db);
  store.upsert({
    backend: "codex", threadId: "pwr-1044", workflowId: BUILTIN_PR_LATE_WORKFLOW_ID, resumedGates: [], updatedAt: T0, done: [],
    heldUntil: refused!.until,
    log: [{ at: T0, stepId: "investigate", stepLabel: "Investigate", event: "note", headOid: head,
      detail: factoryDailyLimitReason(refused!, ", then resume") }],
  });
  return { m, settings, store };
}

function branch(run: FactoryWorkflowRun | undefined, now = T0, ahead = 1): FactoryLocalItem {
  const git = {
    dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: ahead, baseAheadCommitCount: ahead,
    baseTipCommit: base,
  };
  const review = { status: "none" as const, open: 0, rounds: 0 };
  const { plan, badges } = deriveLocalPrePrPlan({
    workflowId: BUILTIN_PR_LATE_WORKFLOW_ID, policyKey: "policy", branchReady: true, headOid: head, agentRunning: false, git, review,
  }, late.steps, run);
  return {
    key: "thread:codex:pwr-1044", projectKey, projectLabel: "Orchard", backend: "codex", threadId: "pwr-1044",
    threadRef: threadRef("pwr-1044"), title: "PWR-1044", detached: false, branch: "pwr-1044", baseBranch: "origin/main",
    headOid: head, agentRunning: false, lastActivityAt: T0, git, review, workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
    workflowName: late.name, policyKey: "policy", prMode: "late", plan, badges, ...(run ? { run } : {}),
    disposition: disposeLocalThread({ plan, autopilotMode: "semi_auto", headOid: head, agentRunning: false, now, run }),
  };
}

/** What an Agent, the desktop voice assistant included, reads for the held branch. */
async function readState(m: BudgetMachine, item: FactoryLocalItem, automation: FactoryProjectAutomation = live) {
  const handler = createFactoryAgentToolsHandler({
    listProjects: async () => [{ key: projectKey, path: "/workspace/orchard", label: "Orchard" }],
    readProject: async () => { throw new Error("A project without a remote has no PR inventory."); },
    readLocalItems: async () => [item],
    readBudget: async () => ({ budget: await m.runtime.readBudget(projectKey), turnMaxUsd: automation.turnMaxUsd,
      assignment: { attestedPlanDigest: "plan", automation } }),
    // The tool reads the default branch's policy before the budget, as the owner does.
    readPolicy: async () => { await m.runtime.readPolicy(projectKey);
      return defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: base, found: false }); },
    readFocus: () => undefined, sendUiCommand: vi.fn(), readGuards: vi.fn(), resolveDecisionAuthority: vi.fn(),
    invokeFactoryAssessment: vi.fn(), dispatchFollowUp: vi.fn(), mergePullRequest: vi.fn(),
  });
  const response = await handler({ operation: "read_factory_state", args: { projectKey }, context: { now: m.state.now } });
  if (!response.ok) throw new Error(response.error.message);
  const data = response.data as {
    budget: { limitUsd: number; remainingUsd: number };
    queue: { needsYou: Record<string, unknown>[]; prePr: Record<string, unknown>[]; summary: { heldCount: number } };
  };
  return { ...data, row: [...data.queue.needsYou, ...data.queue.prePr][0] as {
    reason: string; hold?: Record<string, unknown> & { reason?: string };
  } };
}

describe("a budget hold after the repository limit rises from the $60 default to $500", () => {
  it("shows the $60 refusal only as history beside the $465 that is left now", async () => {
    const { m, settings, store } = await heldInvestigation();
    settings.markdown = policy500;
    const run = store.get("codex", "pwr-1044")!;
    const { budget, queue, row } = await readState(m, branch(run));
    expect(budget).toMatchObject({ limitUsd: 500, limitSource: "repository", remainingUsd: 465 });
    expect(queue.summary.heldCount).toBe(1);
    // The line that the Queue, an Agent and voice read first never repeats the old limit.
    for (const text of [row.reason, row.hold!.reason]) {
      expect(text).toContain("$465.00 left of $500.00");
      expect(text).not.toMatch(/\$60|\$25\.00|daily_spend_usd/);
    }
    expect(row.hold).toMatchObject({
      step: "Investigate", until: new Date(MIDNIGHT).toISOString(), budgetState: "room",
      budgetNow: { limitUsd: 500, limitSource: "repository", remainingUsd: 465, needUsd: 35 },
      recorded: { at: new Date(T0).toISOString(),
        text: "Refused 2026-12-26 00:05 UTC: needed $35.00 with $25.00 left of $60.00 (PwrAgent’s default)." },
    });
    expect(row.hold!.reason).toBe("Held until 00:00 UTC. The budget now has $465.00 left of $500.00 (repository policy), enough for "
      + "the $35.00 this step needs. Resume for this thread in the Factory window to have Factory check it again now.");
    // Reading changes neither the evidence nor the hold.
    expect(store.get("codex", "pwr-1044")).toEqual(run);
    expect(m.today()).toMatchObject({ heldUsd: 35, usedUsd: 35 });
  });

  it.each([
    ["machine", { machineUsd: 40 }, "$5.00 left of $40.00 (this machine)", "short"],
    ["fleet", { fleetUsd: 60 }, "$25.00 left of $60.00 (the fleet share)", "short"],
    ["machine", { machineUsd: 20 }, "$20.00 (this machine)", "over_limit"],
    ["machine", { machineUsd: 100, fleetUsd: 200 }, "$65.00 left of $100.00 (this machine)", "room"],
  ])("compares with a lower %s limit that applies beside the raised one: %o", async (limitSource, lower, shown, budgetState) => {
    const { m, settings, store } = await heldInvestigation();
    Object.assign(settings, lower, { markdown: policy500 });
    const { budget, row } = await readState(m, branch(store.get("codex", "pwr-1044")));
    expect(budget).toMatchObject({ limitSource });
    expect(row.hold).toMatchObject({ budgetState, reason: expect.stringContaining(shown) });
    expect(row.reason).toContain(shown.replace(/ \(.*/u, ""));
    // The ledger is the oracle. The text offers Resume only when the same request would now be admitted.
    const admitted = await m.reserve("again", TURN_USD, "pwr-1044").then(() => true, () => false);
    expect(row.hold!.reason!.includes("Resume for this thread")).toBe(admitted);
    expect(budgetState === "room").toBe(admitted);
  });

  it("drops the hold at 00:00 UTC, when the day's budget is whole again", async () => {
    const { m, settings, store } = await heldInvestigation();
    settings.markdown = policy500;
    const run = store.get("codex", "pwr-1044")!;
    m.state.now = MIDNIGHT - 1;
    expect((await readState(m, branch(run, m.state.now))).row.hold).toMatchObject({ budgetState: "room" });
    m.state.now = MIDNIGHT;
    const { budget, queue, row } = await readState(m, branch(run, m.state.now));
    expect(budget.remainingUsd).toBe(500);
    expect(queue.summary.heldCount).toBe(0);
    expect(row.hold).toBeUndefined();
    expect(row.reason).not.toMatch(/Held|Refused|budget|\$/i);
  });

  it.each([
    ["an excluded thread", { excludedThreadRefs: [threadRef("pwr-1044")] }, "This thread is excluded in Project setup"],
    ["a paused project", { paused: true }, "Factory is paused in Project setup"],
    ["an observing project", { mode: "observe" as const }, "Project setup only observes this project"],
    ["a project with no spending", { spendUsd: 0 }, "Project setup allows no spending"],
  ])("does not offer Resume for %s, although the budget has room", async (_case, change, why) => {
    const { m, settings, store } = await heldInvestigation();
    settings.markdown = policy500;
    const { row } = await readState(m, branch(store.get("codex", "pwr-1044")), { ...live, ...change });
    expect(row.hold).toMatchObject({ budgetState: "no_effect",
      reason: `Held until 00:00 UTC. ${why}, so resuming would not start it.` });
    expect(row.hold).not.toHaveProperty("budgetNow");
  });

  it("does not offer Resume for a branch with nothing left to merge", async () => {
    const { m, settings, store } = await heldInvestigation();
    settings.markdown = policy500;
    const { row } = await readState(m, branch(store.get("codex", "pwr-1044"), T0, 0));
    expect(row.hold).toMatchObject({ budgetState: "no_effect", reason: expect.stringContaining("This branch has no commits to merge") });
    expect(row.reason).not.toMatch(/Resume|\$/);
  });

  it("keeps an operator's pause as a pause, whatever the budget says", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: T0 + HOUR });
    const { m, settings, store } = await heldInvestigation();
    settings.markdown = policy500;
    const item = branch(store.get("codex", "pwr-1044"));
    // Pause for this thread, over the budget hold.
    const control = reserveFactoryLaunchControl(item, { projectKey, backend: "codex", threadId: "pwr-1044", stepId: "investigate",
      override: "hold" }, store);
    const paused = T0 + HOUR + DAY;
    control.saveWorkflowRun({ ...control.readWorkflowRun()!, heldUntil: paused, log: [{ at: T0 + HOUR, stepId: "investigate",
      stepLabel: "Autopilot", event: "note", detail: "Paused Autopilot for this thread" }] });
    control.finish();
    m.state.now = T0 + HOUR;
    const { row } = await readState(m, branch(store.get("codex", "pwr-1044"), m.state.now));
    expect(row.hold).toEqual({ until: new Date(paused).toISOString() });
    expect(row.reason).not.toMatch(/budget|Resume|\$/);
  });
});

type Change =
  | { set: "markdown" | "machineUsd" | "fleetUsd" | "setupUsd"; usd: number | undefined }
  | { charge: number } | { settle: number } | { hours: number };

const usd = fc.constantFrom(0.5, 20, 34.99, 35, 40, 60, 69.99, 70, 100, 500);
const change: fc.Arbitrary<Change> = fc.oneof(
  fc.record({ set: fc.constantFrom("markdown" as const, "machineUsd" as const, "fleetUsd" as const), usd: fc.option(usd, { nil: undefined }) }),
  fc.record({ set: fc.constant("setupUsd" as const), usd }),
  fc.record({ charge: fc.constantFrom(5, 25, 35) }),
  fc.record({ settle: fc.constantFrom(0, 1, 5) }),
  fc.record({ hours: fc.integer({ min: 1, max: 12 }) }),
);

/** Whatever changes while a thread is held, its text agrees with what the ledger would do with a Resume at that moment. */
async function replay(changes: readonly Change[]) {
  const { m, settings, store } = await heldInvestigation();
  const run = store.get("codex", "pwr-1044")!;
  const open: Awaited<ReturnType<BudgetMachine["reserve"]>>[] = [];
  const seen = new Set<string>();
  for (const [step, next] of changes.entries()) {
    if ("set" in next) {
      if (next.set === "markdown") settings.markdown = next.usd === undefined ? undefined : policy500.replace("500", String(next.usd));
      else settings[next.set] = next.usd;
    } else if ("charge" in next) await m.reserve("charge-" + step, next.charge).then((settle) => { open.push(settle); }, () => undefined);
    else if ("settle" in next) await open.pop()?.(next.settle);
    else m.state.now += next.hours * HOUR;

    const { budget, queue, row } = await readState(m, branch(run, m.state.now));
    const held = m.state.now < MIDNIGHT;
    expect(queue.summary.heldCount).toBe(held ? 1 : 0);
    if (!held) {
      expect(row.reason).not.toMatch(/Held|Refused|budget|\$/i);
      continue;
    }
    // The probe's reservation is returned in full, so it changes no later step.
    const admitted = await m.reserve("probe-" + step, TURN_USD, "probe-" + Math.floor(step / 8)).then(async (settle) => {
      await settle(0);
      return true;
    }, () => false);
    seen.add(row.hold!.budgetState as string);
    expect({ step, room: row.hold!.budgetState === "room" }).toEqual({ step, room: admitted });
    expect(row.hold!.reason!.includes("Resume for this thread")).toBe(admitted);
    expect(row.hold!.budgetNow).toMatchObject({ limitUsd: budget.limitUsd, remainingUsd: budget.remainingUsd });
    expect(row.hold!.recorded).toEqual({ at: new Date(T0).toISOString(), text: expect.stringContaining("$25.00 left of $60.00") });
    expect(store.get("codex", "pwr-1044")).toEqual(run);
  }
  return seen;
}

it("agrees with the ledger through any order of limit changes, charges and time", async () => {
  await fc.assert(fc.asyncProperty(fc.array(change, { minLength: 1, maxLength: 10 }), async (changes) => { await replay(changes); }),
    { numRuns: 5 });
});

it("follows the limit up, down on another machine setting, and up again", async () => {
  expect(await replay([{ set: "markdown", usd: 500 }, { set: "machineUsd", usd: 40 }, { set: "fleetUsd", usd: 20 },
    { set: "machineUsd", usd: undefined }, { set: "fleetUsd", usd: undefined }, { hours: 12 }, { hours: 12 }]))
    .toEqual(new Set(["room", "short", "over_limit"]));
});
