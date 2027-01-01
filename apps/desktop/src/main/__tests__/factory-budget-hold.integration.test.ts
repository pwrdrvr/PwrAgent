import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFactoryCost, type FactoryLaunchTurn } from "@pwragent/owner-core/factory-day-cost";
import { defaultFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import { FACTORY_RUN_NOTE_MAX_LENGTH, factoryBudgetOutlook } from "@pwragent/shared/factory-budget";
import type { FactoryRun } from "@pwragent/shared/factory-autopilot";
import type { FactoryProjectOption } from "@pwragent/shared/factory-projection";
import {
  BUILTIN_FACTORY_WORKFLOWS, BUILTIN_PR_LATE_WORKFLOW_ID, deriveLocalPrePrPlan, disposeLocalThread,
  FactoryDailyLimitReached, factoryDailyLimitReason, resolveFactoryProjectAutomation,
  type FactoryLocalItem, type FactoryWorkflowRun,
} from "@pwragent/shared/factory-workflow";
import { SqliteFactoryWorkflowRunStore } from "@pwragent/sqlite-storage/factory-workflow-run-store";
import { createFactoryAgentToolsHandler, handleFactoryProjectSetup } from "../factory/factory-agent-tools-service";
import { drainSchedulerUntil } from "./helpers/dst-kit";
import { budgetMachine, projectKey, T0, threadRef, type BudgetMachine } from "./helpers/factory-budget-machine";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

const TURN_USD = 35;
const MIDNIGHT = (Math.floor(T0 / 86_400_000) + 1) * 86_400_000;
const head = "a".repeat(40);
const base = "b".repeat(40);
const policyKey = "policy";
const late = BUILTIN_FACTORY_WORKFLOWS.find((workflow) => workflow.id === BUILTIN_PR_LATE_WORKFLOW_ID)!;
const project: FactoryProjectOption = { key: projectKey, path: "/workspace/orchard", label: "Orchard" };

/** Project setup allows $500. Neither the repository nor the machine sets a limit, so PwrAgent's $60 default applies. */
function machine() {
  const m = budgetMachine(openInMemoryStateDb(), { setupUsd: 500 });
  cleanups.push(() => m.db.close());
  return m;
}

async function refusal(work: Promise<unknown>) {
  const error = await work.then(() => undefined, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(FactoryDailyLimitReached);
  return error as FactoryDailyLimitReached;
}

/** PWR-1044 as the scheduler leaves it: investigation passed at `base`, then review was refused and held. */
function holdReview(m: BudgetMachine, refused: FactoryDailyLimitReached) {
  const runs = new SqliteFactoryWorkflowRunStore(m.db);
  const run: FactoryWorkflowRun = {
    backend: "codex", threadId: "pwr-1044", workflowId: BUILTIN_PR_LATE_WORKFLOW_ID, resumedGates: [], updatedAt: T0,
    done: [{ stepId: "investigate", headOid: head, baseOid: base, policyKey, at: T0, turnId: "turn-1" }],
    heldUntil: refused.until,
    log: [{ at: T0, stepId: "review", stepLabel: "/review", event: "note", headOid: head,
      detail: factoryDailyLimitReason(refused, ", then resume") }],
  };
  runs.upsert(run);
  return runs.get("codex", "pwr-1044")!;
}

function localItem(run: FactoryWorkflowRun, baseTipCommit: string): FactoryLocalItem {
  const git = {
    dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1, baseAheadCommitCount: 1, baseTipCommit,
  };
  const review = { status: "none" as const, open: 0, rounds: 0 };
  const { plan, badges } = deriveLocalPrePrPlan({
    workflowId: BUILTIN_PR_LATE_WORKFLOW_ID, policyKey, branchReady: true, headOid: head, agentRunning: false, git, review,
  }, late.steps, run);
  return {
    key: "thread:codex:pwr-1044", projectKey, projectLabel: "Orchard", backend: "codex", threadId: "pwr-1044",
    threadRef: threadRef("pwr-1044"), title: "PWR-1044", detached: false, branch: "pwr-1044", baseBranch: "origin/main",
    headOid: head, agentRunning: false, lastActivityAt: T0, git, review, workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
    workflowName: late.name, policyKey, prMode: "late", plan, badges, run,
    disposition: disposeLocalThread({ plan, autopilotMode: "semi_auto", headOid: head, agentRunning: false, now: T0, run }),
  };
}

async function readState(m: BudgetMachine, items: FactoryLocalItem[]) {
  const handler = createFactoryAgentToolsHandler({
    listProjects: async () => [project],
    readProject: async () => { throw new Error("A project without a remote has no PR inventory."); },
    readLocalItems: async () => items,
    readBudget: async () => ({ budget: await m.runtime.readBudget(projectKey), turnMaxUsd: TURN_USD }),
    readPolicy: async () => defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: base, found: false }),
    readFocus: () => undefined, sendUiCommand: vi.fn(), readGuards: vi.fn(), resolveDecisionAuthority: vi.fn(),
    invokeFactoryAssessment: vi.fn(), dispatchFollowUp: vi.fn(), mergePullRequest: vi.fn(),
  });
  const response = await handler({ operation: "read_factory_state", args: { projectKey }, context: { now: T0 } });
  if (!response.ok) throw new Error(response.error.message);
  return response.data as {
    budget: ReturnType<typeof factoryBudgetOutlook>;
    queue: { prePr: Record<string, unknown>[]; needsYou: Record<string, unknown>[]; summary: Record<string, number> };
  };
}

describe("a branch held by the daily limit", () => {
  it("explains the reported hold: $500 in setup, $60 in force, $35 held, review refused", async () => {
    const m = machine();
    await m.reserve("investigate", TURN_USD, "pwr-1044");
    const refused = await refusal(m.reserve("review", TURN_USD, "pwr-1044", "review"));
    expect(refused).toMatchObject({
      dollars: "spent", until: MIDNIGHT, refusal: { needUsd: 35, remainingUsd: 25, limitUsd: 60, source: "default" },
    });
    // A refusal reserves nothing, and the investigation's reservation stays whole with no final charge known.
    expect(m.today()).toMatchObject({ spentUsd: 0, heldUsd: 35, usedUsd: 35 });

    // The run store keeps a note of this length. Before the fix it cut this one at "…daily_spend_usd in".
    const run = holdReview(m, refused);
    const reason = "Needs $35.00; $25.00 left of $60.00 (PwrAgent’s default). Held until 00:00 UTC, "
      + "or set autopilot.daily_spend_usd in .pwragent/FACTORY.md, then resume.";
    expect(run.log!.at(-1)).toMatchObject({ stepLabel: "/review", detail: reason });
    expect(reason.length).toBeLessThanOrEqual(FACTORY_RUN_NOTE_MAX_LENGTH);

    // The stored note is evidence. What a reader sees is the same comparison, made now.
    const current = "Held until 00:00 UTC. The budget now has $25.00 left of $60.00 (PwrAgent’s default), less than the $35.00 this step "
      + "needs. Resuming now would hold it again. To continue sooner, set autopilot.daily_spend_usd in .pwragent/FACTORY.md, then resume.";
    const state = await readState(m, [localItem(run, base)]);
    expect(state.budget).toMatchObject({
      limitUsd: 60, limitSource: "default", chargedUsd: 0, heldUsd: 35, remainingUsd: 25,
      nextReservationUsd: 35, fullTurnsLeft: 0, fullTurnsPerDay: 1, resetsAt: new Date(MIDNIGHT).toISOString(),
    });
    expect(state.queue.summary.heldCount).toBe(1);
    expect(state.queue.needsYou).toEqual([expect.objectContaining({
      title: "PWR-1044", reason: "Budget too low now: $25.00 left of $60.00 · held until 00:00 UTC",
      nextStep: { id: "review", label: "/review", status: "current", detail: "Not run", reservesUsd: 35 },
      hold: { step: "/review", until: new Date(MIDNIGHT).toISOString(), reason: current, budgetState: "short",
        budgetNow: { limitUsd: 60, limitSource: "default", remainingUsd: 25, needUsd: 35 },
        recorded: { at: new Date(T0).toISOString(),
          text: "Refused 2026-12-26 00:05 UTC: needed $35.00 with $25.00 left of $60.00 (PwrAgent’s default)." } },
    })]);
  });

  it("keeps the held step apart from the next step once the base moves", async () => {
    const m = machine();
    await m.reserve("investigate", TURN_USD, "pwr-1044");
    const run = holdReview(m, await refusal(m.reserve("review", TURN_USD, "pwr-1044", "review")));
    const [item] = (await readState(m, [localItem(run, "c".repeat(40))])).queue.needsYou;
    // Before the fix this read "Investigate · Factory daily budget exceeded…", as if Investigate had been refused.
    expect(item!.reason).toBe("Budget too low now: $25.00 left of $60.00 · held until 00:00 UTC · /review was refused");
    expect(item).toMatchObject({
      nextStep: {
        id: "investigate", label: "Investigate", status: "current", reservesUsd: 35,
        rerunBecause: "The base branch moved since this step passed.",
      },
      hold: { step: "/review", until: new Date(MIDNIGHT).toISOString() },
    });
  });

  it("shows a settled charge as charged, and returns only the part the charge left unused", async () => {
    const m = machine();
    const settle = await m.reserve("investigate", TURN_USD, "pwr-1044");
    await settle(12.4);
    expect(m.today()).toMatchObject({ spentUsd: 12.4, heldUsd: 0, usedUsd: 12.4 });
    expect((await readState(m, [])).budget).toMatchObject({
      chargedUsd: 12.4, heldUsd: 0, remainingUsd: 47.6, fullTurnsLeft: 1,
      summary: expect.stringContaining("$12.40 charged, nothing held."),
    });
    // The freed $22.60 admits the review, whose own reservation is held in full.
    await m.reserve("review", TURN_USD, "pwr-1044", "review");
    expect((await readState(m, [])).budget).toMatchObject({
      chargedUsd: 12.4, heldUsd: 35, fullTurnsLeft: 0,
      summary: expect.stringContaining("$12.40 charged, $35.00 held for started turns with no final charge."),
    });
    expect(m.today().usedUsd).toBeCloseTo(47.4, 6);
  });

  it("still refuses the review after a charge settled at its full reservation", async () => {
    const m = machine();
    await (await m.reserve("investigate", TURN_USD, "pwr-1044"))(TURN_USD);
    const refused = await refusal(m.reserve("review", TURN_USD, "pwr-1044", "review"));
    expect(refused.refusal).toEqual({ needUsd: 35, remainingUsd: 25, limitUsd: 60, source: "default" });
    expect((await readState(m, [])).budget).toMatchObject({ chargedUsd: 35, heldUsd: 0, remainingUsd: 25, fullTurnsLeft: 0 });
  });

  it("names a limit that one turn exceeds, where waiting for a new day cannot help", async () => {
    const m = budgetMachine(openInMemoryStateDb(), { setupUsd: 500, machineUsd: 20 });
    cleanups.push(() => m.db.close());
    const refused = await refusal(m.reserve("investigate", TURN_USD, "pwr-1044"));
    expect(refused).toMatchObject({ dollars: "turn", refusal: { needUsd: 35, remainingUsd: 20, limitUsd: 20, source: "machine" } });
    expect(factoryDailyLimitReason(refused, ", then resume")).toBe("One turn needs $35.00, over the $20.00 daily limit (this machine). "
      + "Raise daily_spend_usd in this machine’s config.toml, then resume.");
    expect(m.today().usedUsd).toBe(0);
  });

  it("reports true remaining balance and neutral advice when a machine limit drops mid-flight beside Autopilot usage", async () => {
    const settings = { setupUsd: 500, machineUsd: undefined as number | undefined };
    let dropMidFlight = false;
    const m = budgetMachine(openInMemoryStateDb(), settings, async (label) => {
      if (label === "setup" && dropMidFlight) settings.machineUsd = 20;
    });
    cleanups.push(() => m.db.close());
    // Autopilot spent $15 on an attached PR outside the launch ledger.
    await m.attach(1);
    m.bind(1, "builder", "autopilot-builder");
    m.usage("autopilot-builder", 15, T0);
    expect(m.today().usedUsd).toBe(15);

    dropMidFlight = true;
    const refused = await refusal(m.reserve("investigate", TURN_USD, "pwr-1044"));
    expect(refused).toMatchObject({
      dollars: "turn",
      refusal: { needUsd: 35, remainingUsd: 5, limitUsd: 20 },
    });
    expect(refused.refusal?.source).toBeUndefined();
    const reason = factoryDailyLimitReason(refused, ", then resume");
    expect(reason).not.toContain("Project setup");
    expect(reason).toContain("One turn needs $35.00, over the $20.00 daily limit.");
  });

  it("deduplicates cold-start policy reads across concurrent readBudget calls", async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 2, max: 8 }), async (scheduler, concurrency) => {
      let policyReads = 0;
      const m = budgetMachine(openInMemoryStateDb(), { setupUsd: 500 }, async (label) => {
        if (label === "policy") {
          policyReads += 1;
          await scheduler.schedule(Promise.resolve(), `policy-${policyReads}`);
        }
      });
      try {
        let settled = false;
        const all = Promise.all(Array.from({ length: concurrency }, () => m.runtime.readBudget(projectKey)))
          .finally(() => { settled = true; });
        await drainSchedulerUntil(scheduler, () => settled);
        const budgets = await all;
        expect(policyReads).toBe(1);
        for (const b of budgets) expect(b.limitUsd).toBe(60);
      } finally {
        m.db.close();
      }
    }), { numRuns: 5 });
  });

  it("does not count an actively running thread as held in read_factory_state even if an older heldUntil remains", async () => {
    const m = machine();
    await m.reserve("investigate", TURN_USD, "pwr-1044");
    const run = holdReview(m, await refusal(m.reserve("review", TURN_USD, "pwr-1044", "review")));
    const runningItem: FactoryLocalItem = {
      ...localItem(run, base),
      agentRunning: true,
      disposition: disposeLocalThread({
        plan: localItem(run, base).plan, autopilotMode: "semi_auto", headOid: head, agentRunning: true, now: T0, run,
      }),
    };
    const state = await readState(m, [runningItem]);
    expect(state.queue.summary.heldCount).toBe(0);
    expect(state.queue.needsYou).toEqual([]);
    expect(state.queue.prePr[0]).toMatchObject({
      agentRunning: true,
      hold: {
        step: "/review", until: new Date(MIDNIGHT).toISOString(), budgetState: "short",
        reason: expect.stringContaining("The budget now has $25.00 left of $60.00"),
        recorded: { at: new Date(T0).toISOString(), text: expect.stringContaining("needed $35.00") },
      },
    });
  });

  it("keeps hold metadata and heldCount when a review repair round is budget-held while retaining run.running", async () => {
    const m = machine();
    await m.reserve("investigate", TURN_USD, "pwr-1044");
    const refused = await refusal(m.reserve("review", TURN_USD, "pwr-1044", "review"));
    const reason = factoryDailyLimitReason(refused, ", then resume");
    const repairHeldRun: FactoryWorkflowRun = {
      backend: "codex", threadId: "pwr-1044", workflowId: BUILTIN_PR_LATE_WORKFLOW_ID, resumedGates: [], updatedAt: T0,
      done: [{ stepId: "investigate", headOid: head, baseOid: base, policyKey, at: T0, turnId: "turn-1" }],
      running: {
        stepId: "review", startedAt: T0,
        claim: {
          claimId: "claim-1", planDigest: "plan-1", projectKey, worktreePath: "/workspace/orchard",
          branch: "pwr-1044", baseBranch: "origin/main", headOid: head, baseOid: base, policyKey,
        },
      },
      heldUntil: refused.until,
      log: [{ at: T0, stepId: "review", stepLabel: "/review", event: "note", headOid: head, detail: reason }],
    };
    const item = localItem(repairHeldRun, base);
    expect(item.disposition.nextStep).toMatchObject({ step: { id: "review" }, status: "running" });
    const state = await readState(m, [item]);
    expect(state.queue.summary.heldCount).toBe(1);
    const heldEntry = [...state.queue.needsYou, ...((state.queue as { prePr?: Record<string, unknown>[] }).prePr ?? [])]
      .find((entry) => entry.title === "PWR-1044");
    expect(heldEntry).toMatchObject({
      hold: { step: "/review", until: new Date(MIDNIGHT).toISOString(), budgetState: "short",
        reason: expect.stringContaining("$25.00 left of $60.00") },
    });
  });

  it("omits coding turn reservations in read_factory_project_setup for non-PR-Late workflows and $0 daily limits", async () => {
    const policy = {
      directory: "/workspace/orchard",
      origin: { host: "github.com", owner: "acme", repo: "orchard" },
      policy: defaultFactoryPolicy({ ref: "refs/remotes/origin/main", commitOid: base, found: false }),
      warnings: [] as string[],
    };
    const readSetup = async (workflowId: string, spendUsd: number) => {
      const assignment = {
        workflowId, attestedPlanDigest: "plan-1",
        automation: { ...resolveFactoryProjectAutomation(), spendUsd, turnMaxUsd: 35, models: { investigation: "m", review: "m", repair: "m", decision: "d" } },
      };
      const config = {
        tracking: { [projectKey]: true },
        workflowLibrary: { workflows: [], snippets: [], assignments: { [projectKey]: assignment } },
      };
      const response = await handleFactoryProjectSetup({
        readRegisteredPolicy: async () => policy,
        environment: async () => ({
          owner: { instanceId: "local", label: "Local" },
          ownership: { complete: true, warnings: [] },
          localOnly: false, localThreadRefs: [], config,
          modelPlan: () => ({ digest: "plan-1", summaries: [], holds: [] }),
          costToday: { day: "2026-12-26", spentUsd: 0, heldUsd: 0, usedUsd: 0 },
        }),
        listSkills: async () => [],
        readLoopConfig: () => undefined,
        linearDiscovery: () => "missing",
        enroll: async () => { throw new Error("unused"); },
        readLibrary: () => config.workflowLibrary,
        authorizedAgent: async () => true,
        saveAssignment: async () => config.workflowLibrary,
      }, { operation: "read_factory_project_setup", args: { projectKey }, context: { now: T0 } });
      if (!response.ok) throw new Error(response.error.message);
      return (response.data as { budget: ReturnType<typeof factoryBudgetOutlook> }).budget;
    };
    // Non-PR-Late workflow reserves no coding turns even if turnMaxUsd remained on automation.
    const prEarly = await readSetup("pr-early", 500);
    expect(prEarly).not.toHaveProperty("nextReservationUsd");
    expect(prEarly).not.toHaveProperty("fullTurnsLeft");
    // $0 daily limit stops coding turns and omits turn reservations.
    const zeroLimit = await readSetup(BUILTIN_PR_LATE_WORKFLOW_ID, 0);
    expect(zeroLimit).not.toHaveProperty("nextReservationUsd");
    expect(zeroLimit).not.toHaveProperty("fullTurnsLeft");
    // Active PR Late with positive daily limit reports turn reservations as expected.
    const prLate = await readSetup(BUILTIN_PR_LATE_WORKFLOW_ID, 500);
    expect(prLate).toMatchObject({ nextReservationUsd: 35, fullTurnsLeft: 1, fullTurnsPerDay: 1 });
  });

  it("scans each launch turn once across threads in readFactoryCost (O(T + L), not O(T * L))", () => {
    const probe = (threads: number, turns: number) => {
      let threadRefReads = 0;
      const runs = Array.from({ length: threads }, (_, i) => ({
        threads: { builder: threadRef(`builder-${i}`) },
        steps: [],
        review: {},
      })) as unknown as FactoryRun[];
      const launchTurns: FactoryLaunchTurn[] = Array.from({ length: turns }, (_, i) => {
        const ref = threadRef(`builder-${i % threads}`);
        return {
          get threadRef() {
            threadRefReads += 1;
            return ref;
          },
          day: Math.floor(T0 / 86_400_000),
          at: T0,
          micros: 1_000_000,
        };
      });
      readFactoryCost({
        listRunsUpdatedSince: () => runs,
        readLaunchCharges: () => ({ usedMicros: turns * 1_000_000, heldMicros: 0, turns: launchTurns }),
        readThreadUsage: () => new Map(),
      }, projectKey, T0);
      return threadRefReads;
    };
    const small = probe(50, 50);
    const large = probe(100, 100);
    // Linear indexing visits each launch turn once (50 -> 100), not T * L (2,500 -> 10,000).
    expect(small).toBeLessThanOrEqual(50);
    expect(large).toBeLessThanOrEqual(100);
  });
});
