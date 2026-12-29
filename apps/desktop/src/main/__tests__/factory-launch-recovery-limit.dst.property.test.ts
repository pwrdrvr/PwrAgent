import fc from "fast-check";
import { expect, it } from "vitest";
import { fixture } from "./helpers/factory-recovery";
import { createFactoryLaunchRecovery } from "../factory-launch-recovery";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { factoryLaunchSpend } from "../factory/factory-launch-spend";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const DAY = 86_400_000;
type LimitOp = { kind: "check" } | { kind: "restart" } | { kind: "advance"; hours: number }
  | { kind: "limit" | "save"; usd: number } | { kind: "turn"; usd: number } | { kind: "other"; usd: number };
interface LimitScenario { cause: "transient" | "regression" | "conflict"; limit: number; turn: number; steps: LimitOp[] }

/** Real recovery engine and ledger. Only CI, the provider and Git are simulated. */
async function recoverUnderLimit({ cause, limit, turn, steps }: LimitScenario) {
  const db = openInMemoryStateDb();
  try {
    const f = fixture();
    f.set(cause === "conflict" ? "regression" : cause);
    f.event.pr.mergeState = cause === "conflict" ? "conflicting" : "mergeable";
    Object.assign(f.automation, { spendUsd: limit, turnMaxUsd: turn });
    let now = 1_700_000_000_000;
    f.deps.now = () => now;
    const store = new SqliteFactoryLaunchSpendStore(db);
    const ledger = factoryLaunchSpend(store, async () => f.automation, () => now);
    let refused = 0;
    const reserve: typeof f.deps.reserveSpend = async (request) => {
      const spent = store.used(f.event.projectKey, Math.floor(now / DAY));
      try {
        const settle = await ledger.reserveSpend(request);
        expect(store.used(f.event.projectKey, Math.floor(now / DAY))).toBeLessThanOrEqual(f.automation.spendUsd * 1e6);
        return settle;
      } catch (error) {
        refused++;
        expect(store.used(f.event.projectKey, Math.floor(now / DAY))).toBe(spent);
        throw error;
      }
    };
    f.deps.reserveSpend = reserve;
    const asked: string[] = [];
    /** Saved while the next attempt is running, after it read the settings. */
    let saving: number | undefined;
    const attached = f.deps.check;
    f.deps.check = async (...input) => {
      if (saving !== undefined) f.automation.spendUsd = saving;
      saving = undefined;
      return attached(...input);
    };
    f.deps.classify = async ({ event, automation, claimId, definition, reserved, authorize: ready }) => {
      await ready();
      await reserve({ projectKey: event.projectKey, threadRef: event.threadRef, claimId, planDigest: automation.planDigest, maxUsd: 0.1, kind: "decision" });
      reserved("jev-test", 0.1);
      asked.push(JSON.stringify(definition));
      return { answers: [{ choice: cause }] };
    };
    f.deps.conflict = async ({ recovery }) => {
      const signal = AbortSignal.timeout(60_000);
      await recovery!.decide({ stage: "classify" }, {}, signal);
      await recovery!.admitTurn("strong", "codex");
      f.effects.push("resolver");
      await recovery!.decide({ stage: "judge" }, {}, signal);
      await recovery!.verify("/detached", f.candidate);
      f.effects.push("push/resolved");
      return "ok";
    };
    const work = () => f.effects.filter((effect) => /^(retry|repair|resolver)/.test(effect));
    const sent = () => f.effects.filter((effect) => effect === "retry" || effect.startsWith("push"));
    let engine = createFactoryLaunchRecovery(f.deps);
    /** One PR check, as the desktop service makes it. */
    const check = async () => {
      const before = f.effects.length;
      const receipt = engine.receipt(f.event.pr);
      const again = engine.resumable(f.event.pr, f.event.projectKey);
      if (receipt && !again) return;
      const denied = refused;
      const saved = saving !== undefined && saving !== f.automation.spendUsd;
      const row = await engine.handle(f.event);
      expect(work().length).toBeLessThanOrEqual(1);
      expect(sent().length).toBeLessThanOrEqual(1);
      expect(new Set(asked).size).toBe(asked.length);
      if (refused > denied) {
        expect(row).toMatchObject({ phase: "held", detail: expect.stringMatching(
          /^((Needs \$\d+\.\d\d; \$\d+\.\d\d left of|One turn needs) \$\d+\.\d\d|(Factory daily budget exceeded|One turn can cost more than the daily limit) after a repair turn ran)/) });
        // Only work that never started can wait. Anything else belongs to a person.
        expect(Boolean(row!.wait)).toBe(work().length === 0);
        expect(sent()).toEqual([]);
        // A new day can't fit one charge above the whole limit. Only a change to the costs can.
        if (row!.wait) expect(row!.wait.until).toBe(row!.detail.startsWith("One turn") ? undefined : (Math.floor(now / DAY) + 1) * DAY);
      } else if (saved) {
        // Saving a cost can't end a repair that hasn't started. The next check uses the new costs.
        expect(row).toMatchObject({ phase: "held", wait: {} });
        expect(work()).toEqual([]);
      } else if (row?.wait) {
        expect(f.effects).toHaveLength(before);
      } else expect(sent()).toHaveLength(1);
    };
    await check();
    for (const [index, step] of steps.entries()) {
      if (step.kind === "check") await check();
      else if (step.kind === "restart") engine = createFactoryLaunchRecovery(f.deps);
      else if (step.kind === "advance") now += step.hours * 3_600_000;
      else if (step.kind === "limit") f.automation.spendUsd = step.usd;
      else if (step.kind === "save") saving = step.usd;
      else if (step.kind === "turn") f.automation.turnMaxUsd = step.usd;
      else if (step.kind === "other") {
        await ledger.reserveSpend({ projectKey: f.event.projectKey, threadRef: "other-" + index, claimId: "other-" + index,
          planDigest: f.automation.planDigest, maxUsd: step.usd, kind: "investigation" }).catch(() => {});
      }
    }
    // Raising the limit finishes the repair, unless a paid turn already ran.
    const stuck = engine.receipt(f.event.pr);
    saving = undefined;
    f.automation.spendUsd = 1_000;
    await check();
    expect(sent()).toHaveLength(stuck && !stuck.wait && !stuck.counters.pushes && !stuck.counters.failedJobRetries ? 0 : 1);
  } finally {
    db.close();
  }
}

const usd = fc.constantFrom(0.1, 0.5, 1, 1.1, 1.2, 2, 3);
const limitScenario: fc.Arbitrary<LimitScenario> = fc.record({
  cause: fc.constantFrom("transient" as const, "regression" as const, "conflict" as const), limit: usd, turn: usd,
  steps: fc.array(fc.oneof(
    { weight: 4, arbitrary: fc.constant<LimitOp>({ kind: "check" }) },
    { weight: 1, arbitrary: fc.constant<LimitOp>({ kind: "restart" }) },
    { weight: 3, arbitrary: fc.constantFrom(0.05, 1, 12, 24).map((hours): LimitOp => ({ kind: "advance", hours })) },
    { weight: 3, arbitrary: fc.tuple(fc.constantFrom("limit" as const, "save" as const, "turn" as const, "other" as const), usd)
      .map(([kind, amount]): LimitOp => ({ kind, usd: amount })) },
  ), { maxLength: 12 }),
});

// Each stopped the repair for good, or never named the limit, before the fix.
it.each<[string, LimitScenario]>([
  ["the decision doesn't fit today", { cause: "regression", limit: 0.05, turn: 1, steps: [{ kind: "check" }] }],
  ["the turn doesn't fit today", { cause: "regression", limit: 1, turn: 1, steps: [{ kind: "advance", hours: 24 }, { kind: "check" }] }],
  ["one turn costs more than the whole limit", { cause: "regression", limit: 1, turn: 2, steps: [{ kind: "advance", hours: 24 }, { kind: "check" }] }],
  ["the limit is saved again while the repair is offered again", { cause: "regression", limit: 0.05, turn: 1,
    steps: [{ kind: "limit", usd: 2 }, { kind: "save", usd: 3 }, { kind: "advance", hours: 1 }, { kind: "check" }] }],
  ["a conflict can't be judged after its resolver ran", { cause: "conflict", limit: 1.1, turn: 1, steps: [] }],
])("names the daily limit and resumes safely when %s", (_name, scenario) => recoverUnderLimit(scenario));

it("offers a repair again after a daily limit, and never repeats paid or uncertain work", async () => {
  await fc.assert(fc.asyncProperty(limitScenario, recoverUnderLimit), { numRuns: 5 });
});
