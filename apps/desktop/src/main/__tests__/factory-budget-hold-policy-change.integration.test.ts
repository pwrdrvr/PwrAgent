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
    readBudget: async () => ({ budget: await m.runtime.readBudget(projectKey), turnMaxUsd: automation.turnMaxUsd, automation }),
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
  });
});
void [HOUR, reserveFactoryLaunchControl];
