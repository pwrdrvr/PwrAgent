import fc from "fast-check";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import type { FactoryProjectSetupSnapshot } from "@pwragent/shared/factory-workflow";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { factoryDecisionAuthority } from "../factory/factory-decision-authority";
import { factoryLaunchAuthority } from "../factory/factory-launch-authority";
import { createOpenAIDecisionsAgentToolsHandler } from "../openai-decisions/openai-decisions-runtime";
import { createSimulatedClock, drainSchedulerUntil } from "./helpers/dst-kit";
import { openInMemoryStateDb } from "./sqlite-test-utils";

const threadRef = "worker";
const dayMs = 86_400_000;
type Account = "A" | "B";
type Op = { do: "call" } | { do: "account"; id: Account } | { do: "approve"; cents: number }
  | { do: "confirm" } | { do: "pause" | "lease"; on: boolean } | { do: "clock"; ms: number };

const db = openInMemoryStateDb();
afterAll(() => db.close());
afterEach(() => { vi.unstubAllGlobals(); });

const evidence = (pr: number) => ({
  pullRequest: `https://github.com/owner/repo/pull/${pr}`, headSha: "a".repeat(40), baseSha: "b".repeat(40),
  outcome: "Document installation", change: "{}",
  evidence: [{ kind: "test", reference: "check:Build", observation: "passed", headSha: "a".repeat(40) }],
});

/** Real authority, ledger and decisions client. The settings, setup reads and wire answer in any order. */
function simulate(projectKey: string, step: (label: string) => Promise<unknown>) {
  const store = new SqliteFactoryLaunchSpendStore(db);
  const world = { account: "A" as Account, paused: false, lease: true, dailyUsd: 5,
    calls: undefined as { account: Account; maxUsd: number } | undefined, confirmed: undefined as Account | undefined,
    shareUsd: undefined as number | undefined };
  const reads = { setup: 0 };
  const wire: Account[] = [];
  const reserved: { plan: string; day: number; micros: number }[] = [];
  const authority = factoryLaunchAuthority({
    async readSetup() {
      reads.setup++;
      const digest = `turns-${world.account}`;
      const snapshot = {
        projectKey, tracked: true, owner: { instanceId: "local" }, ownership: { complete: true }, effectiveMode: "semi_auto",
        localPolicy: { autopilotMode: "semi_auto" }, eligibleThreadRefs: [threadRef], plan: { digest, holds: [] },
        assignment: world.confirmed ? { attestedPlanDigest: `turns-${world.confirmed}` } : {},
        automation: { mode: "live", paused: world.paused, excludedThreadRefs: [], spendUsd: world.dailyUsd,
          models: { decision: "jev-latest" }, jevMaxUsd: 1 },
        ...world.calls?.account === world.account
          ? { decisionCalls: { planDigest: `calls-${world.account}-${world.calls.maxUsd}`, maxUsd: world.calls.maxUsd } } : {},
      } as unknown as FactoryProjectSetupSnapshot;
      await step("setup");
      return snapshot;
    },
    leaseHeld: () => world.lease, currentLimitUsd: () => world.shareUsd, primaryRepository: async () => "owner/repo",
    store: {
      used: (...args) => store.used(...args),
      reserve(input) {
        store.reserve(input);
        reserved.push({ plan: input.plan, day: input.day, micros: input.reserved });
      },
      settle: (...args) => store.settle(...args),
    } as SqliteFactoryLaunchSpendStore,
  });
  const read = <T,>(label: string, value: () => T) => async () => {
    const current = value();
    await step(label);
    return current;
  };
  const jev = () => ({ jev: { apiKeyId: world.account, model: "jev-latest" } });
  const settings = {
    resolveDecisionModelSettings: jev as never,
    resolveOpenAIDecisionsSettings: () => ({ enabled: false }),
    resolveOpenAIDecisionsApiKey: async () => undefined, hasOpenAIDecisionsApiKey: async () => false,
    resolveDecisionApiKey: async () => world.account, hasDecisionApiKey: read("ready", () => true),
    resolveDecisionApiKeyWithSource: read("key", () => ({ value: `key-${world.account}`, source: "vault" as const, apiKeyId: world.account })),
  };
  vi.stubGlobal("fetch", async (_url: unknown, init: RequestInit) => {
    wire.push(new Headers(init.headers).get("authorization")!.slice(-1) as Account);
    await step("wire");
    return Response.json({ model: "jev-latest", answers: {
      impact: { choice: "limited", probabilities: { limited: 1 } },
      evidence_coverage: { probabilities: { comprehensive: 1 } },
      regression_risk: { choice: "low", probabilities: { low: 1 } },
    } });
  });
  const handler = createOpenAIDecisionsAgentToolsHandler({ settings, recordUsageLines: async () => {} });
  const resolve = factoryDecisionAuthority(settings, authority);
  async function call(pr: number) {
    const granted = await resolve(projectKey, threadRef, `pr-${pr}`);
    if (!granted || "hold" in granted) return false;
    return handler.invokeFactoryAssessment({ backend: "codex", threadId: threadRef }, granted, evidence(pr)).then(() => true, () => false);
  }
  return { world, wire, reserved, reads, authority, call };
}

let trial = 0;
async function replay(scheduler: fc.Scheduler, ops: Op[]) {
  const clock = createSimulatedClock(dayMs * 100 + dayMs / 2);
  try {
    const h = simulate(`project-${trial++}`, (label) => scheduler.schedule(Promise.resolve(), label));
    const pending: Promise<unknown>[] = [];
    let finished = 0;
    let pr = 0;
    const apply = (op: Op) => {
      if (op.do === "call") pending.push(h.call(pr++).finally(() => { finished++; }));
      else if (op.do === "account") h.world.account = op.id;
      else if (op.do === "approve") h.world.calls = { account: h.world.account, maxUsd: op.cents / 100 };
      else if (op.do === "confirm") h.world.confirmed = h.world.account;
      else if (op.do === "clock") clock.jump(op.ms);
      else h.world[op.do === "pause" ? "paused" : "lease"] = op.on;
    };
    const { task } = scheduler.scheduleSequence(ops.map((op) => ({ label: JSON.stringify(op), builder: async () => apply(op) })));
    let applied = false;
    void task.then(() => { applied = true; });
    const settled = () => applied && finished === pending.length;
    await drainSchedulerUntil(scheduler, settled);

    // Every request was reserved first, under the plan that names the account it was sent to.
    const plans = h.reserved.map((entry) => entry.plan.split("-")[1]);
    const unmatched = [...plans];
    for (const account of h.wire) {
      const index = unmatched.indexOf(account);
      expect({ account, reservedFor: index < 0 ? plans : "its own plan" }).toEqual({ account, reservedFor: "its own plan" });
      unmatched.splice(index, 1);
    }
    const days = new Map<number, number>();
    for (const { day, micros } of h.reserved) days.set(day, (days.get(day) ?? 0) + micros);
    for (const total of days.values()) expect(total).toBeLessThanOrEqual(5_000_000);

    // Once quiet, a call runs exactly when the current settings authorize it and the day has room.
    const { calls, confirmed, account, paused, lease } = h.world;
    const maxUsd = calls?.account === account ? calls.maxUsd : confirmed === account ? 1 : undefined;
    const today = Math.floor(clock.now() / dayMs);
    const used = days.get(today) ?? 0;
    const count = h.reserved.filter((entry) => entry.day === today).length;
    const sent = h.wire.length;
    apply({ do: "call" });
    await drainSchedulerUntil(scheduler, settled);
    expect(h.wire.length - sent).toBe(Number(maxUsd !== undefined && !paused && lease
      && used + Math.round(maxUsd * 1e6) <= 5_000_000 && count < 8));
  } finally {
    clock.restore();
  }
}

const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<Op>({ do: "call" }) },
  { weight: 3, arbitrary: fc.constantFrom<Account>("A", "B").map((id): Op => ({ do: "account", id })) },
  { weight: 2, arbitrary: fc.constantFrom(50, 201, 403, 500).map((cents): Op => ({ do: "approve", cents })) },
  { weight: 1, arbitrary: fc.constant<Op>({ do: "confirm" }) },
  { weight: 1, arbitrary: fc.record({ do: fc.constantFrom("pause" as const, "lease" as const), on: fc.boolean() }) },
  { weight: 1, arbitrary: fc.constantFrom(-dayMs, -1000, 1000, dayMs).map((ms): Op => ({ do: "clock", ms })) },
);

it("sends a decision only to the account whose plan reserved it, whatever order reads and changes settle", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(op, { minLength: 3, maxLength: 14, size: "max" }),
    (scheduler, ops) => replay(scheduler, [{ do: "approve", cents: 201 }, ...ops])), { numRuns: 5 });
});

it("refuses a call when the account changes to another one and back while its authority is read", async () => {
  const h: ReturnType<typeof simulate> = simulate("aba", async (label) => {
    // The plan was read under A. The account and key are read under B, and A is back before the call is sent.
    if (label === "setup") h.world.account = h.reads.setup === 1 ? "B" : "A";
    if (label === "key") h.world.account = "A";
  });
  h.world.calls = { account: "A", maxUsd: 1 };
  await h.call(1);
  expect(h.wire).toEqual([]);
  expect(h.reserved).toEqual([]);
});

it("reads the project setup once at each authority check", async () => {
  // A setup read lists every thread, model and account, so a second one doubles the cost of each decision.
  const h = simulate("reads", async () => {});
  h.world.confirmed = "A";
  await h.authority.readRiskAutomation("reads", threadRef);
  expect(h.reads.setup).toBe(1);
  await h.authority.reserveSpend({ projectKey: "reads", threadRef, claimId: "c", planDigest: "turns-A", kind: "decision", maxUsd: 1 });
  expect(h.reads.setup).toBe(2);
});

it.each([{ shareUsd: 0.3, sent: 0 }, { shareUsd: 0.5, sent: 1 }])(
  "caps an approved call at this machine's share when it drops to $shareUsd during the setup read",
  async ({ shareUsd, sent }) => {
    const h = simulate(`project-${trial++}`, async () => {
      if (h.reads.setup === 3) h.world.shareUsd = shareUsd;
    });
    h.world.calls = { account: "A", maxUsd: 0.5 };
    expect(await h.call(1)).toBe(sent === 1);
    expect({ sent: h.wire.length, reads: h.reads.setup }).toEqual({ sent, reads: 3 });
  },
);
