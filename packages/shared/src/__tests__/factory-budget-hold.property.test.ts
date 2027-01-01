import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  classifyFactoryCodingSubscription,
  effectiveFactoryDailyLimit,
  explicitHigherLevelDailyLimit,
  FACTORY_RUN_NOTE_MAX_LENGTH,
  factoryBudgetOutlook,
  factoryDailyLimitNote,
  factoryDailyLimitRefusalReason,
  factoryDailyLimitSources,
  factoryDailyTurnsNote,
  readFactoryDailyLimitRefusal,
  resolveFactoryCodingBudgetMode,
  type FactoryDailyLimit,
  type FactoryDailyLimitSource,
  type FactoryDayBudget,
} from "../factory-budget";
import { factoryBudgetHold } from "../factory-budget-hold";
import {
  BUILTIN_FACTORY_WORKFLOWS,
  BUILTIN_PR_LATE_WORKFLOW_ID,
  deriveLocalPrePrPlan,
  disposeLocalThread,
  FactoryDailyLimitReached,
  factoryDailyLimitReason,
  factoryItemBudgetHold,
  factoryLaunchTurnsPerBranch,
  factoryLocalHold,
  factoryReceiptStaleReason,
  type FactoryWorkflowRun,
} from "../factory-workflow";

const sources = Object.keys(factoryDailyLimitSources) as FactoryDailyLimitSource[];
const DAY = 86_400_000;
/** 00:05 UTC, five minutes into the day of the report. */
const NOW = Date.UTC(2026, 11, 28, 0, 5);
const MIDNIGHT = Date.UTC(2026, 11, 29);

/** Project setup allows $500, and no repository or machine limit is set, so PwrAgent's $60 default applies. */
const reportedLimits: FactoryDailyLimit[] = [{ source: "setup", usd: 500 }, { source: "default", usd: 60 }];

function budget(spentUsd: number, heldUsd: number, limits = reportedLimits): FactoryDayBudget {
  const limitUsd = Math.min(...limits.map((limit) => limit.usd));
  const usedUsd = spentUsd + heldUsd;
  return { day: "2026-12-28", spentUsd, heldUsd, usedUsd, limitUsd, limits, remainingUsd: Math.max(0, limitUsd - usedUsd) };
}

describe("a daily limit refusal", () => {
  it("explains the reported review hold in full within a run note", () => {
    const refused = new FactoryDailyLimitReached("Factory daily budget exceeded", MIDNIGHT, "spent", undefined, {
      needUsd: 35, remainingUsd: 25, limitUsd: 60, source: "default",
    });
    const reason = factoryDailyLimitReason(refused, ", then resume");
    expect(reason).toBe("Needs $35.00; $25.00 left of $60.00 (PwrAgent’s default). Held until 00:00 UTC, "
      + "or set autopilot.daily_spend_usd in .pwragent/FACTORY.md, then resume.");
    expect(reason.length).toBeLessThanOrEqual(FACTORY_RUN_NOTE_MAX_LENGTH);
  });

  it("says a new day cannot help when one turn exceeds the whole limit", () => {
    expect(factoryDailyLimitRefusalReason({ needUsd: 35, remainingUsd: 20, limitUsd: 20, source: "machine" }, false, ", then resume"))
      .toBe("One turn needs $35.00, over the $20.00 daily limit (this machine). "
        + "Raise daily_spend_usd in this machine’s config.toml, then resume.");
  });

  // The rule the truncated report broke: a reason is never cut, and its amounts and limit come before any advice.
  it("always fits a run note with the amounts, the limit and its source", () => {
    const usd = fc.integer({ min: 0, max: 9_999_999 }).map((cents) => cents / 100);
    fc.assert(fc.property(
      usd, usd, usd, fc.option(fc.constantFrom(...sources), { nil: undefined }), fc.boolean(),
      fc.constantFrom("", ", then resume", ", then resume this thread"),
      (needUsd, remainingUsd, limitUsd, source, waits, then) => {
        const reason = factoryDailyLimitRefusalReason({ needUsd, remainingUsd, limitUsd, source }, waits, then);
        expect(reason.length).toBeLessThanOrEqual(FACTORY_RUN_NOTE_MAX_LENGTH);
        expect(reason.endsWith(".")).toBe(true);
        expect(reason).toContain("$" + needUsd.toFixed(2));
        expect(reason).toContain("$" + limitUsd.toFixed(2));
        if (source) expect(reason).toContain(`(${factoryDailyLimitSources[source]})`);
        if (waits) {
          expect(reason).toContain(`$${remainingUsd.toFixed(2)} left of`);
          expect(reason).toContain("Held until 00:00 UTC");
        }
      },
    ));
  });

  it("never rounds a shortfall into an amount that looks like enough", () => {
    // $24.999 is left and $25.00 is needed.
    expect(factoryDailyLimitRefusalReason({ needUsd: 25, remainingUsd: 24.999, limitUsd: 60 }, true))
      .toContain("Needs $25.00; $24.99 left of $60.00.");
  });

  it("never points to Project setup when the binding limit source is unknown", () => {
    const usd = fc.integer({ min: 1, max: 500_000 }).map((cents) => cents / 100);
    fc.assert(fc.property(usd, usd, usd, fc.boolean(), fc.constantFrom("", ", then resume"), (needUsd, remainingUsd, limitUsd, waits, then) => {
      const reason = factoryDailyLimitRefusalReason({ needUsd, remainingUsd, limitUsd }, waits, then);
      expect(reason.length).toBeLessThanOrEqual(FACTORY_RUN_NOTE_MAX_LENGTH);
      expect(reason).not.toContain("Project setup");
    }));
  });

  it("never blames Project setup when a higher-level or default limit ties at the lowest cap", () => {
    const nonSetup = fc.constantFrom("default" as const, "repository" as const, "machine" as const, "fleet" as const);
    const usd = fc.integer({ min: 1, max: 500_000 }).map((cents) => cents / 100);
    fc.assert(fc.property(usd, nonSetup, (cap, other) => {
      const tied: FactoryDailyLimit[] = [{ source: "setup", usd: cap }, { source: other, usd: cap }];
      expect(effectiveFactoryDailyLimit(tied)).toEqual({ source: other, usd: cap });
      expect(factoryBudgetOutlook(budget(0, 0, tied), 35).limitSource).toBe(other);
    }));
  });

  it("keeps the wording of a refusal that carries no amounts", () => {
    expect(factoryDailyLimitReason(new FactoryDailyLimitReached("Factory daily thread limit reached", MIDNIGHT)))
      .toBe("Factory daily thread limit reached. Continues after 00:00 UTC.");
    expect(factoryDailyLimitReason(new FactoryDailyLimitReached("Factory daily budget exceeded", MIDNIGHT, "spent"), ", then resume this thread"))
      .toBe("Factory daily budget exceeded. Continues after 00:00 UTC. To continue sooner, raise the daily limit in Project setup, then resume this thread.");
  });
});

describe("the budget outlook", () => {
  it("shows the reported day: a $35 hold leaves $25, which is no full turn", () => {
    expect(factoryBudgetOutlook(budget(0, 35), 35)).toEqual({
      day: "2026-12-28", limitUsd: 60, limitSource: "default", chargedUsd: 0, heldUsd: 35, remainingUsd: 25,
      nextReservationUsd: 35, fullTurnsLeft: 0, fullTurnsPerDay: 1, resetsAt: "2026-12-29T00:00:00.000Z",
      summary: "$25.00 left of $60.00 today, set by PwrAgent’s default: $0.00 charged, "
        + "$35.00 held for started turns with no final charge. "
        + "Each coding turn reserves $35.00: 0 full turns left today, 1 full turn in a whole day. Resets at 00:00 UTC.",
    });
  });

  it("counts a settled charge as charged, and frees only what the charge did not use", () => {
    // Settled at the full $35: nothing is held, and the day is no better off.
    expect(factoryBudgetOutlook(budget(35, 0), 35)).toMatchObject({
      chargedUsd: 35, heldUsd: 0, remainingUsd: 25, fullTurnsLeft: 0,
      summary: expect.stringContaining("$35.00 charged, nothing held."),
    });
    // Settled at $12.40: the other $22.60 returns, and one more turn fits.
    expect(factoryBudgetOutlook(budget(12.4, 0), 35)).toMatchObject({
      chargedUsd: 12.4, heldUsd: 0, remainingUsd: 47.6, fullTurnsLeft: 1, fullTurnsPerDay: 1,
    });
  });

  it("reports no turn count until the per-turn maximum is confirmed", () => {
    const outlook = factoryBudgetOutlook(budget(0, 0), undefined);
    expect(outlook).not.toHaveProperty("fullTurnsLeft");
    expect(outlook).not.toHaveProperty("nextReservationUsd");
    expect(outlook.summary).toContain("No coding turn is reserved until Project setup has a daily limit and a confirmed per-turn maximum.");
  });

  it("counts no turns when a turn reserves nothing, and says a $0 daily limit stops coding turns", () => {
    const outlook = factoryBudgetOutlook(budget(0, 0), 0);
    expect(outlook).toMatchObject({ nextReservationUsd: 0, summary: expect.stringContaining("A coding turn reserves $0.00, so the limit holds none back.") });
    expect(outlook).not.toHaveProperty("fullTurnsLeft");
    const blocked = factoryBudgetOutlook(budget(0, 0, [{ source: "setup", usd: 500 }, { source: "machine", usd: 0 }]), 0);
    expect(blocked.summary).not.toContain("holds none back");
    expect(blocked.summary).toContain("The $0.00 daily limit stops coding turns until it is raised.");
  });

  // Oracle: the ledger admits a turn exactly while used + reserved <= limit, in whole micros.
  it("counts exactly the turns the ledger would admit", () => {
    const micros = fc.integer({ min: 0, max: 500_000_000 });
    fc.assert(fc.property(micros, micros, fc.integer({ min: 1, max: 100_000_000 }), fc.constantFrom(...sources),
      (limit, used, turn, source) => {
        const day = budget(Math.min(used, limit) / 1_000_000, 0, [{ source, usd: limit / 1_000_000 }]);
        let admitted = 0;
        for (let total = Math.min(used, limit); total + turn <= limit && admitted < 1_000; total += turn) admitted += 1;
        const outlook = factoryBudgetOutlook(day, turn / 1_000_000);
        if (admitted < 1_000) expect(outlook.fullTurnsLeft).toBe(admitted);
        expect(outlook.limitSource).toBe(source);
        expect(outlook.fullTurnsPerDay).toBe(Math.floor(limit / turn));
      }));
  });

  it("warns in setup when the limit cannot pay for one branch in a day", () => {
    const late = BUILTIN_FACTORY_WORKFLOWS.find((workflow) => workflow.id === BUILTIN_PR_LATE_WORKFLOW_ID)!;
    const needed = factoryLaunchTurnsPerBranch({ workflowId: late.id, steps: late.steps });
    // Investigation and review each reserve a turn.
    expect(needed).toBe(2);
    expect(factoryDailyTurnsNote(60, 35, needed))
      .toBe("$60.00 a day pays for 1 full turn of $35.00. One branch needs at least 2, so it cannot finish in one day.");
    expect(factoryDailyTurnsNote(20, 35, needed))
      .toBe("$20.00 a day pays for 0 full turns of $35.00. No coding turn can start until the limit covers one.");
    expect(factoryDailyTurnsNote(70, 35, needed)).toBeUndefined();
    expect(factoryDailyTurnsNote(60, undefined, needed)).toBeUndefined();
    expect(factoryLaunchTurnsPerBranch({ workflowId: "pr-early", steps: late.steps })).toBe(0);
  });
});

describe("a held PR Late branch", () => {
  const head = "a".repeat(40);
  const base = "b".repeat(40);
  const policyKey = "policy";
  const late = BUILTIN_FACTORY_WORKFLOWS.find((workflow) => workflow.id === BUILTIN_PR_LATE_WORKFLOW_ID)!;
  const reason = "Needs $35.00; $25.00 left of $60.00 (PwrAgent’s default). Held until 00:00 UTC, "
    + "or set autopilot.daily_spend_usd in .pwragent/FACTORY.md, then resume.";
  /** Without a live budget the line only says what happened, and when. */
  const recorded = "Refused 2026-12-28 00:05 UTC: needed $35.00 with $25.00 left of $60.00 (PwrAgent’s default).";
  /** Investigation passed at `base`, then review was refused and held until midnight. */
  const run: FactoryWorkflowRun = {
    backend: "codex", threadId: "pwr-1044", workflowId: BUILTIN_PR_LATE_WORKFLOW_ID, resumedGates: [], updatedAt: NOW,
    done: [{ stepId: "investigate", headOid: head, baseOid: base, policyKey, at: NOW - 60_000, turnId: "turn-1" }],
    heldUntil: MIDNIGHT,
    log: [
      { at: NOW - 60_000, stepId: "investigate", stepLabel: "Investigate", event: "passed", headOid: head },
      { at: NOW, stepId: "review", stepLabel: "/review", event: "started", headOid: head },
      { at: NOW, stepId: "review", stepLabel: "/review", event: "note", headOid: head, detail: reason },
    ],
  };

  function read(baseTipCommit: string, headOid = head) {
    const { plan } = deriveLocalPrePrPlan({
      workflowId: BUILTIN_PR_LATE_WORKFLOW_ID, policyKey, branchReady: true, headOid, agentRunning: false,
      git: { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1, baseAheadCommitCount: 1, baseTipCommit },
      review: { status: "none", open: 0, rounds: 0 },
    }, late.steps, run);
    return disposeLocalThread({ plan, autopilotMode: "semi_auto", headOid, agentRunning: false, now: NOW, run });
  }

  it("shows the refused step and its dated refusal while the plan still stands at it", () => {
    const disposition = read(base);
    expect(disposition.nextStep?.step.id).toBe("review");
    expect(disposition.reasonLine).toBe("/review · Held until 00:00 UTC. " + recorded);
  });

  // The report: the base moved after review was held, so the plan returned to Investigate
  // and the queue showed review's refusal as if Investigate had been refused.
  it.each([
    ["the base branch moves", "c".repeat(40), head, "The base branch moved since this step passed."],
    ["the branch gets a commit", base, "d".repeat(40), "The branch has new commits since this step passed."],
  ])("names the held step apart from the next one after %s", (_case, baseOid, headOid, why) => {
    const disposition = read(baseOid, headOid);
    expect(disposition.nextStep?.step.id).toBe("investigate");
    expect(disposition.reasonLine).toBe("Investigate is next (Re-run · new work) · /review held until 00:00 UTC. " + recorded);
    expect(disposition.reasonLine).not.toContain("Investigate · Needs");
    expect(factoryReceiptStaleReason(run.done[0], { headOid, baseOid, policyKey })).toBe(why);
  });

  it("reads the hold from the run until it ends", () => {
    expect(factoryLocalHold(run, NOW)).toEqual({ until: MIDNIGHT, at: NOW, stepId: "review", stepLabel: "/review", reason });
    expect(factoryLocalHold(run, MIDNIGHT)).toBeUndefined();
    expect(factoryLocalHold({ ...run, heldUntil: NOW + DAY, log: [{ at: NOW, stepId: "review", stepLabel: "Autopilot", event: "note",
      detail: "Paused Autopilot for this thread" }] }, NOW)).toEqual({ until: NOW + DAY });
    expect(factoryReceiptStaleReason(run.done[0], { headOid: head, baseOid: base, policyKey })).toBeUndefined();
  });
});

describe("subscription unlimited coding mode", () => {
  it("defaults to capped and never treats missing or unknown settings as unlimited", () => {
    expect(resolveFactoryCodingBudgetMode()).toBe("capped");
    expect(resolveFactoryCodingBudgetMode({})).toBe("capped");
    expect(resolveFactoryCodingBudgetMode({ codingBudgetMode: "capped" })).toBe("capped");
    expect(resolveFactoryCodingBudgetMode({ codingBudgetMode: "unlimited" })).toBe("unlimited");
  });

  it("isolates explicit higher-level daily limits apart from setup and PwrAgent's default", () => {
    expect(explicitHigherLevelDailyLimit([{ source: "setup", usd: 500 }, { source: "default", usd: 60 }])).toBeUndefined();
    expect(explicitHigherLevelDailyLimit([
      { source: "setup", usd: 500 }, { source: "default", usd: 60 },
      { source: "repository", usd: 120 }, { source: "machine", usd: 45 }, { source: "fleet", usd: 90 },
    ])).toEqual({ source: "machine", usd: 45 });
  });

  it("classifies verified fixed-tier coding subscriptions fail-closed across backends and billing modes", () => {
    expect(classifyFactoryCodingSubscription({
      kind: "codex", available: true, account: { type: "chatgpt", accountId: "acct-1", planType: "pro" },
      rateLimits: [{ name: "Weekly", usedPercent: 20 }],
    })).toEqual({ eligible: true, plan: "pro" });
    expect(classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "acct-2", planType: "max_5x" },
      claudeExtraUsage: { enabled: false },
      rateLimits: [{ name: "Weekly", usedPercent: 20 }],
      claude: { authMethod: "claude-account", authStatus: "signed-in" },
    })).toEqual({ eligible: true, plan: "max_5x" });
    // Fail closed for API keys, OpenCode, unverified accounts, metered plans, and unavailable harnesses.
    for (const ineligible of [
      { kind: "codex" as const, available: true, account: { type: "apiKey" as const, accountId: "a", planType: "pro" } },
      { kind: "codex" as const, available: true, account: { accountId: "a", planType: "pro", requiresOpenaiAuth: true } },
      { kind: "codex" as const, available: true, account: { type: "provider" as const, accountId: "a", planType: "pro" } },
      { kind: "codex" as const, available: true, codexOpenAiProviderEnabled: false, account: { type: "chatgpt" as const, accountId: "a", planType: "pro" } },
      { kind: "claude" as const, available: true, account: { accountId: "a", planType: "max" }, claude: { authMethod: "api-key" as const, authStatus: "signed-in" as const } },
      { kind: "claude" as const, available: true, account: { accountId: "a", planType: "pro" }, claude: { authMethod: "claude-account" as const, authStatus: "sign-in-required" as const } },
      { kind: "claude" as const, available: true, account: { accountId: "a", planType: "vertex" } },
      { kind: "claude" as const, available: true, account: { accountId: "a", planType: "test" } },
      { kind: "acp:opencode" as const, available: true, account: { type: "provider" as const, accountId: "a", planType: "pro" } },
      { kind: "codex" as const, available: true },
      { kind: "codex" as const, available: false, account: { type: "chatgpt" as const, accountId: "a", planType: "pro" } },
      { kind: "codex" as const, available: true, discoveryPending: true, account: { type: "chatgpt" as const, accountId: "a", planType: "pro" } },
    ]) {
      expect(classifyFactoryCodingSubscription({ ...ineligible, rateLimits: [{ name: "Weekly", usedPercent: 20 }] }).eligible).toBe(false);
    }
    // Paid overages / credits: allowed with disclosure only while included subscription quota is verified and <100%;
    // refused whenever overage is active or included quota is exhausted/unverified.
    const withSafeOverage = classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "a", planType: "max" },
      claudeExtraUsage: { enabled: false },
      rateLimits: [
        { name: "5-hour", usedPercent: 40 },
        { name: "Extra usage", limitId: "extra_usage", usedPercent: 0 },
      ],
    });
    expect(withSafeOverage).toMatchObject({ eligible: true, plan: "max", disclosure: expect.stringContaining("A running turn can still use paid credits") });
    expect(classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "a", planType: "max" },
      claudeExtraUsage: { enabled: false },
      rateLimits: [
        { name: "5-hour", usedPercent: 100 },
        { name: "Extra usage", limitId: "extra_usage", usedPercent: 0 },
      ],
    }).eligible).toBe(false);
    expect(classifyFactoryCodingSubscription({
      kind: "codex", available: true, account: { type: "chatgpt", accountId: "a", planType: "pro" },
      rateLimits: [
        { name: "5-hour", usedPercent: 100 },
        { name: "Credits", windowKey: "credits", hasCredits: true, unlimited: false },
      ],
    }).eligible).toBe(false);
  });

  it.each([true, false, undefined])("recognizes a verified ChatGPT workspace independently of requiresOpenaiAuth=%s", requiresOpenaiAuth => {
    const account = { accountId: "workspace", planType: "pro", requiresOpenaiAuth };
    for (const type of ["chatgpt", "apiKey", undefined] as const) {
      expect(classifyFactoryCodingSubscription({
        kind: "codex", available: true, account: { ...account, type },
        rateLimits: [{ name: "Weekly", usedPercent: 20 }],
      }).eligible).toBe(type === "chatgpt");
    }
  });

  it.each([
    { name: "5-hour", windowKey: "primary" as const, usedPercent: undefined },
    { name: "Overage", usedPercent: 10 },
  ])("holds $name even alongside a healthy weekly window", row => {
    expect(classifyFactoryCodingSubscription({
      kind: "codex", available: true, account: { type: "chatgpt", accountId: "workspace", planType: "pro" },
      rateLimits: [{ name: "Weekly", windowKey: "secondary", usedPercent: 20 }, row],
    }).eligible).toBe(false);
  });

  it("does not infer Claude paid usage from cached weekly limits", () => {
    expect(classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "a", planType: "max" },
      claude: { authMethod: "claude-account", authStatus: "signed-in" },
      rateLimits: [{ name: "Weekly", usedPercent: 50 }],
    }).eligible).toBe(false);
  });

  it("does not let a zero overage row hide paid Claude usage reported by the SDK", () => {
    expect(classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "a", planType: "max" },
      claude: { authMethod: "claude-account", authStatus: "signed-in" },
      rateLimits: [{ name: "Weekly", usedPercent: 30 }, { name: "Extra usage", usedPercent: 0 }],
      claudeExtraUsage: { enabled: true, usedCredits: 1, usedPercent: 0 },
    }).eligible).toBe(false);
  });

  it("reports disabled coding dollar limits, metered balance, held vs charged, and holds clearly in outlook", () => {
    const active = factoryBudgetOutlook(budget(1.25, 0.5, [{ source: "setup", usd: 5 }, { source: "default", usd: 60 }]), undefined, {
      codingBudgetMode: "unlimited",
    });
    expect(active).toMatchObject({
      codingBudgetMode: "unlimited",
      codingDollarLimitDisabled: true,
      chargedUsd: 1.25,
      heldUsd: 0.5,
      remainingUsd: 3.25,
      resetsAt: "2026-12-29T00:00:00.000Z",
    });
    expect(active).not.toHaveProperty("nextReservationUsd");
    expect(active).not.toHaveProperty("fullTurnsLeft");
    expect(active.codingBudgetNote).toContain("24 threads/day, 8 coding turns/thread/day, 8 decisions/thread/day");
    expect(active.summary).toContain("Subscription coding dollar limit is disabled");
    expect(active.summary).toContain("$1.25 charged, $0.50 held for started turns with no final charge. Resets at 00:00 UTC.");

    const held = factoryBudgetOutlook(budget(0, 0, [{ source: "setup", usd: 500 }, { source: "machine", usd: 40 }]), 35, {
      codingBudgetMode: "unlimited",
      codingBudgetHoldReason: "Explicit this machine daily limit ($40.00) cannot be bypassed by subscription unlimited coding.",
    });
    expect(held).toMatchObject({
      codingBudgetMode: "unlimited",
      codingDollarLimitDisabled: false,
      nextReservationUsd: 35,
      fullTurnsLeft: 1,
    });
    expect(held.summary).toContain("Subscription unlimited coding is held:");

    expect(factoryDailyTurnsNote(60, 35, 2, "unlimited")).toBeUndefined();
    expect(factoryDailyLimitNote(reportedLimits, "unlimited")).toContain("Eligible subscription coding turns are not limited by this dollar cap.");
    expect(factoryDailyLimitNote([{ source: "setup", usd: 500 }, { source: "machine", usd: 40 }], "unlimited"))
      .toContain("this machine stops at $40.00");
  });

  it("fails closed on NaN usage, multiple overage rows, case-variant overage IDs, and $0 daily limits", () => {
    // NaN overage usedPercent must never pass `usedPercent > 0`.
    expect(classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "a", planType: "max" },
      claudeExtraUsage: { enabled: false },
      rateLimits: [
        { name: "5-hour", usedPercent: 20 },
        { name: "Extra usage", limitId: "extra_usage", usedPercent: Number.NaN },
      ],
    }).eligible).toBe(false);

    // NaN subscription window usedPercent alongside paid credits must fail closed.
    expect(classifyFactoryCodingSubscription({
      kind: "codex", available: true, account: { type: "chatgpt", accountId: "a", planType: "pro" },
      rateLimits: [
        { name: "5-hour", usedPercent: Number.NaN },
        { name: "Credits", windowKey: "credits", hasCredits: true, unlimited: false },
      ],
    }).eligible).toBe(false);

    // A second active overage row after a 0% overage row must not be masked by Array.find().
    expect(classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "a", planType: "max" },
      claudeExtraUsage: { enabled: false },
      rateLimits: [
        { name: "5-hour", usedPercent: 25 },
        { name: "Extra usage", limitId: "extra_usage", usedPercent: 0 },
        { name: "Overage", limitId: "overage", usedPercent: 15 },
      ],
    }).eligible).toBe(false);

    // Case-variant limitId / windowKey overage markers must fail closed.
    expect(classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "a", planType: "max" },
      claudeExtraUsage: { enabled: false },
      rateLimits: [
        { name: "5-hour", usedPercent: 25 },
        { name: "Usage", limitId: "EXTRA_USAGE", usedPercent: 12 },
      ],
    }).eligible).toBe(false);

    // A $0 daily limit must never report codingDollarLimitDisabled: true, even if no explicit hold reason was threaded.
    const zeroBudget = factoryBudgetOutlook(budget(0, 0, [{ source: "setup", usd: 0 }]), undefined, {
      codingBudgetMode: "unlimited",
    });
    expect(zeroBudget.codingDollarLimitDisabled).toBe(false);
    expect(zeroBudget.summary).not.toContain("Subscription coding dollar limit is disabled");
    expect(zeroBudget.summary).toContain("Subscription unlimited coding is held:");

    // Claude extra_usage observed outside BackendSummary.rateLimits must fail closed when active or unverified.
    expect(classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "a", planType: "max" },
      claude: { authMethod: "claude-account", authStatus: "signed-in" },
      rateLimits: [{ name: "5-hour limit", limitId: "five_hour", usedPercent: 25 }],
      claudeExtraUsage: { enabled: true, usedCredits: 50, usedPercent: null },
    }).eligible).toBe(false);
    expect(classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "a", planType: "max" },
      claude: { authMethod: "claude-account", authStatus: "signed-in" },
      rateLimits: [{ name: "5-hour limit", limitId: "five_hour", usedPercent: 100 }],
      claudeExtraUsage: { enabled: true, usedCredits: 0, usedPercent: 0 },
    }).eligible).toBe(false);
    expect(classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "a", planType: "max" },
      claude: { authMethod: "claude-account", authStatus: "signed-in" },
      rateLimits: [{ name: "5-hour limit", limitId: "five_hour", usedPercent: 25 }],
      claudeExtraUsage: { enabled: true, usedCredits: null, usedPercent: null },
    }).eligible).toBe(false);
    expect(classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "a", planType: "max" },
      claude: { authMethod: "claude-account", authStatus: "signed-in" },
      rateLimits: [{ name: "5-hour limit", limitId: "five_hour", usedPercent: 25 }],
      claudeExtraUsage: { enabled: true, usedCredits: 0, usedPercent: null },
    })).toMatchObject({
      eligible: true,
      plan: "max",
      disclosure: expect.stringContaining("A running turn can still use paid credits"),
    });
    expect(classifyFactoryCodingSubscription({
      kind: "claude", available: true, account: { accountId: "a", planType: "max" },
      claude: { authMethod: "claude-account", authStatus: "signed-in" },
      rateLimits: [{ name: "5-hour limit", limitId: "five_hour", usedPercent: 25 }],
      claudeExtraUsage: { enabled: false, usedCredits: 50, usedPercent: 20 },
    })).toEqual({ eligible: true, plan: "max" });
  });

  it("never marks an account eligible when any overage/credit invariant is violated across arbitrary rate-limit lists", () => {
    type RateLimitRow = NonNullable<Parameters<typeof classifyFactoryCodingSubscription>[0]["rateLimits"]>[number];
    const windowRow = fc.oneof(
      fc.record({
        kind: fc.constant("included"),
        name: fc.constantFrom("5-hour", "Weekly"),
        usedPercent: fc.oneof(fc.double({ min: 0, max: 120, noNaN: false }), fc.constant(undefined)),
        expires: fc.boolean(),
      }),
      fc.record({
        kind: fc.constant("paid"),
        name: fc.constantFrom("Extra usage", "Overage", "Metered"),
        limitId: fc.constantFrom("overage", "OVERAGE", "extra_usage", "EXTRA_USAGE"),
        windowKey: fc.constantFrom("primary" as const, "secondary" as const, "individual" as const, undefined),
        usedPercent: fc.oneof(fc.constant(0), fc.double({ min: 0.1, max: 100, noNaN: true }), fc.constant(Number.NaN), fc.constant(undefined)),
      }),
      fc.record({
        kind: fc.constant("paid"), name: fc.constantFrom("Overage", "Extra usage"),
        usedPercent: fc.constantFrom(0, 10, undefined),
      }),
      fc.record({
        kind: fc.constant("credits"),
        name: fc.constantFrom("Credits", "CREDITS"),
        windowKey: fc.constant("credits" as const),
        hasCredits: fc.boolean(),
        unlimited: fc.boolean(),
      }),
    );

    fc.assert(fc.property(fc.array(windowRow, { minLength: 0, maxLength: 8 }), (rows) => {
      const rateLimits: RateLimitRow[] = rows.map(({ kind: _kind, ...row }) => row);
      const result = classifyFactoryCodingSubscription({
        kind: "claude",
        available: true,
        account: { accountId: "acct-prop", planType: "max" },
        claudeExtraUsage: { enabled: false },
        claude: { authMethod: "claude-account", authStatus: "signed-in" },
        rateLimits,
      });
      // The generator knows which rows represent included quota and which
      // represent paid usage. Credits alone never establish included quota.
      const windows = rows.filter(row => row.kind === "included" && !("expires" in row && row.expires));
      const mustReject = !windows.length || windows.some(row => !("usedPercent" in row && row.usedPercent !== undefined && row.usedPercent < 100))
        || rows.some(row => row.kind === "paid" && (!("usedPercent" in row) || row.usedPercent !== 0));
      expect(result.eligible).toBe(!mustReject);
    }), { numRuns: Number(process.env.MBT_RUNS ?? 60) });
  });
});

describe("a budget hold against the live budget", () => {
  const amounts = fc.integer({ min: 1, max: 600_000_000 }).map((value) => value / 1_000_000);
  const automation = { mode: "live" as const, paused: false, excludedThreadRefs: [] as string[], spendUsd: 500 };
  const hold = (reason: string) => ({ until: MIDNIGHT, at: NOW, stepId: "review", stepLabel: "/review", reason });

  it("recognizes every refusal the ledger can write, and nothing else", () => {
    fc.assert(fc.property(amounts, amounts, amounts, fc.option(fc.constantFrom(...sources), { nil: undefined }), fc.boolean(),
      fc.constantFrom("", ", then resume"), (needUsd, remainingUsd, limitUsd, source, waits, then) => {
        const note = factoryDailyLimitRefusalReason({ needUsd, remainingUsd, limitUsd, source }, waits, then);
        const read = readFactoryDailyLimitRefusal(note)!;
        expect(read.needUsd).toBeCloseTo(needUsd, 1);
        // The evidence keeps the amounts and drops advice that belonged to that moment.
        for (const amount of note.match(/\$\d+\.\d\d/gu)!) expect(read.text).toContain(amount);
        expect(read.text).not.toMatch(/raise|resume|FACTORY\.md|Held/u);
      }));
    // The phone shows this text, so only the names of the limits pass through it.
    expect(readFactoryDailyLimitRefusal("Needs $35.00; $25.00 left of $60.00 (/Users/fixture/private). Held until 00:00 UTC."))
      .toEqual({ needUsd: 35, text: "needed $35.00 with $25.00 left of $60.00" });
    expect(readFactoryDailyLimitRefusal("Factory daily budget exceeded. Continues after 00:00 UTC.")).toEqual({ text: "the daily budget was exceeded" });
    for (const note of [undefined, "", "Factory daily thread limit reached. Continues after 00:00 UTC.", "Paused Autopilot for this thread",
      "Factory was paused during this step.", "Private budget accounting"]) expect(readFactoryDailyLimitRefusal(note)).toBeUndefined();
  });

  it("offers Resume exactly when the live budget covers the turn and nothing else stops the thread", () => {
    fc.assert(fc.property(fc.record({
      usedUsd: amounts, turnMaxUsd: amounts, limits: fc.array(fc.record({ source: fc.constantFrom(...sources), usd: amounts }), { minLength: 1, maxLength: 4 }),
      // Weighted, so that most cases reach the comparison.
      stop: fc.oneof({ weight: 3, arbitrary: fc.constant(undefined) },
        { weight: 1, arbitrary: fc.constantFrom("paused", "excluded", "merged", "observe", "unattested") }),
      reading: fc.oneof({ weight: 4, arbitrary: fc.constant("current") }, { weight: 1, arbitrary: fc.constantFrom("older", "yesterday") }),
    }), ({ stop, reading, ...rest }) => {
      const at = { ...rest, paused: stop === "paused", excluded: stop === "excluded", merged: stop === "merged",
        observe: stop === "observe", attested: stop !== "unattested", old: reading === "older",
        day: reading === "yesterday" ? "2026-12-27" : "2026-12-28" };
      const live = { ...budget(0, at.usedUsd, at.limits), day: at.day };
      const status = factoryBudgetHold(hold(factoryDailyLimitRefusalReason({ needUsd: 35, remainingUsd: 25, limitUsd: 60, source: "default" }, true)), {
        budget: live, budgetReadAt: at.old ? NOW - 1 : NOW, threadRef: "thread",
        assignment: { ...(at.attested ? { attestedPlanDigest: "plan" } : {}), automation: { ...automation, turnMaxUsd: at.turnMaxUsd,
          paused: at.paused, mode: at.observe ? "observe" : "live", excludedThreadRefs: at.excluded ? ["thread"] : [] } },
        ...(at.merged ? { finished: "The pull request for this branch merged" } : {}),
      }, NOW)!;
      const stopped = at.paused || at.excluded || at.merged || at.observe || !at.attested;
      const current = !at.old && at.day === "2026-12-28";
      // The ledger's own comparison, in micros.
      const fits = Math.round(at.usedUsd * 1e6) + Math.round(at.turnMaxUsd * 1e6) <= Math.round(live.limitUsd * 1e6);
      expect(status.state === "room").toBe(!stopped && current && fits);
      expect(status.summary.includes("Resume for this thread")).toBe(status.state === "room");
      expect(status.state === "no_effect").toBe(stopped);
      expect(status.state === "unknown").toBe(!stopped && !current);
      // The recorded amounts reach the summary only as a dated refusal.
      if (status.state !== "unknown") expect(status.summary).not.toContain("Refused");
      expect(status.recorded.text).toContain("Refused 2026-12-28 00:05 UTC");
      expect(status.summary.startsWith("Held until 00:00 UTC. ")).toBe(true);
      expect(status.summary.length).toBeLessThanOrEqual(300);
    }));
  });

  it.each([
    [465, "room"], [465.01, "short"], [500, "short"],
  ])("agrees with the ledger when $%s of $500 is used and the turn needs exactly $35", (usedUsd, state) => {
    const refused = hold(factoryDailyLimitRefusalReason({ needUsd: 35, remainingUsd: 25, limitUsd: 60, source: "default" }, true));
    expect(factoryBudgetHold(refused, { budget: budget(0, usedUsd, [{ source: "repository", usd: 500 }]) }, NOW)?.state).toBe(state);
  });

  it("treats a turn that needs the whole limit as one that fits a new day", () => {
    const refused = hold(factoryDailyLimitRefusalReason({ needUsd: 35, remainingUsd: 25, limitUsd: 60, source: "default" }, true));
    expect(factoryBudgetHold(refused, { budget: budget(0, 1, [{ source: "machine", usd: 35 }]) }, NOW)?.state).toBe("short");
    expect(factoryBudgetHold(refused, { budget: budget(0, 0, [{ source: "machine", usd: 35 }]) }, NOW)?.state).toBe("room");
  });

  it("does not compare a peer's branch with this machine's budget", () => {
    const run: FactoryWorkflowRun = { backend: "codex", threadId: "t", workflowId: "pr-late", done: [], resumedGates: [], updatedAt: NOW,
      heldUntil: MIDNIGHT, log: [{ at: NOW, stepId: "review", stepLabel: "/review", event: "note",
        detail: factoryDailyLimitRefusalReason({ needUsd: 35, remainingUsd: 25, limitUsd: 60, source: "default" }, true) }] };
    const git = { dirtyFiles: 0, dirtyAdditions: 0, dirtyDeletions: 0, untrackedFiles: 0, unpushedCommits: 1, baseAheadCommitCount: 1 };
    const context = { budget: budget(0, 35, [{ source: "repository", usd: 500 }]) };
    const local = { run, git, threadRef: "thread" };
    expect(factoryItemBudgetHold(local, context, NOW)?.state).toBe("room");
    expect(factoryItemBudgetHold({ ...local, peer: { instanceId: "m2", instanceLabel: "M2" } }, context, NOW))
      .toMatchObject({ state: "unknown", summary: expect.stringContaining("Refused 2026-12-28 00:05 UTC") });
    expect(factoryItemBudgetHold(local, context, MIDNIGHT)).toBeUndefined();
  });

  it("follows subscription coding only when the owner says that it skips the limit", () => {
    const note = hold(factoryDailyLimitRefusalReason({ needUsd: 35, remainingUsd: 25, limitUsd: 60, source: "default" }, true));
    const assignment = { attestedPlanDigest: "plan", automation: { ...automation, codingBudgetMode: "unlimited" as const } };
    const live = budget(0, 0, [{ source: "setup", usd: 500 }]);
    expect(factoryBudgetHold(note, { budget: live, assignment }, NOW)?.state).toBe("unknown");
    expect(factoryBudgetHold(note, { budget: live, assignment, unlimitedCoding: true }, NOW))
      .toMatchObject({ state: "room", summary: expect.stringContaining("no longer use the daily dollar limit") });
  });
});
