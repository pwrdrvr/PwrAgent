import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";
import { createManualPrRun, FactoryAutopilotEngine } from "@pwragent/owner-core/factory-autopilot-engine";
import { defaultFactoryPolicy, parseFactoryPolicy } from "@pwragent/owner-core/factory-policy";
import type { FactoryAutopilotProjectSnapshot, FactoryRun } from "@pwragent/shared/factory-autopilot";
import { factoryDailyLimitNote } from "@pwragent/shared/factory-budget";
import { buildThreadUrl } from "@pwragent/shared/contracts/thread-link";
import { normalizeFactoryPrUrl } from "@pwragent/shared/factory-walkthrough";
import { SqliteFactoryAutopilotStore } from "@pwragent/sqlite-storage/factory-autopilot-store";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { createOwnerFactoryAutopilot } from "../factory/factory-autopilot-runtime";
import { factoryCostReader } from "../factory/factory-cost";
import { factoryLaunchSpend } from "../factory/factory-launch-spend";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { StateDb } from "../state/state-db";
import { createTempStateDb, openInMemoryStateDb, removeTempStateDbDir } from "./sqlite-test-utils";

const projectKey = "directory:/workspace/orchard";
const repository = "acme/orchard";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Five minutes into a UTC day, as in the 1.6.43 report. */
const T0 = Date.UTC(2026, 11, 26, 0, 5);
const base = "f".repeat(40);
const head = (n: number) => n.toString(16).padStart(40, "0");
const prUrl = (n: number) => `https://github.com/${repository}/pull/${n}`;
const threadRef = (threadId: string) => buildThreadUrl({ backend: "codex", threadId });
const missingPolicy = { ref: "refs/remotes/origin/main", commitOid: base, found: false };

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function machine(db = openInMemoryStateDb(), options: {
  now?: number; markdown?: string; machineUsd?: number; setupUsd?: number; fleetUsd?: number;
} = {}) {
  const state = { now: options.now ?? T0, links: new Map<number, string>() };
  const runs = new SqliteFactoryAutopilotStore(db);
  const ledgerStore = new SqliteFactoryLaunchSpendStore(db);
  const overlay = new SqliteOverlayStore(db);
  const readCost = factoryCostReader({ runs, ledger: ledgerStore, usage: overlay });
  const local = options.machineUsd === undefined ? {} : { dailySpendUsd: options.machineUsd };
  const parsed = () => parseFactoryPolicy(options.markdown, { ...missingPolicy, found: options.markdown !== undefined }, local);
  const runtime = createOwnerFactoryAutopilot({
    store: runs, now: () => state.now, leaseHeld: () => true,
    resolveProjectDir: async () => "/workspace/orchard", resolveProjectRepository: async () => repository,
    policyReader: { readDefaultBranchPolicy: async () => parsed() },
    readLocalPolicy: () => local,
    readCost,
    readThreadEstimateUsd: (thread) => overlay.readThreadsSpendUsd([thread]),
    readSpendingAuthority: async () => ({ setupUsd: options.setupUsd, fleetUsd: options.fleetUsd }),
    resolveLinkedThreads: () => Object.fromEntries([...state.links].map(([n, threadId]) => [normalizeFactoryPrUrl(prUrl(n))!, {
      backend: "codex" as const, threadId, threadRef: threadRef(threadId), title: threadId, running: false,
      openPrCount: 1, canCloseAndSettle: false,
    }])),
  });
  const limitUsd = () => Math.min(parsed().policy.autopilot.dailySpendUsd, options.setupUsd ?? Infinity, options.fleetUsd ?? Infinity);
  const ledger = factoryLaunchSpend(ledgerStore, async () => ({ spendUsd: limitUsd(), planDigest: "plan" }), () => state.now,
    undefined, (key, now) => readCost(key, now).usedUsd);
  let line = 0;
  return {
    db, state, runs, ledger, ledgerStore, overlay, runtime, limitUsd,
    today: () => readCost(projectKey, state.now),
    snapshot: async () => await runtime.command({ action: "snapshot", projectKey, repository }) as FactoryAutopilotProjectSnapshot,
    attach: async (n: number, lifecycle?: "open" | "merged") => await runtime.command({
      action: "attach_pr", projectKey, repository, repositoryId: "repo", prNumber: n, title: `PR ${n}`, url: prUrl(n),
      headOid: head(n), baseOid: base, ...(lifecycle ? { lifecycle } : {}),
    }),
    run: (n: number) => runs.listRuns(projectKey, 100).find((run) => run.prNumber === n)!,
    bind: (n: number, role: "builder" | "verifier" | "steward", threadId: string) => runtime.engine.applyEvent(
      projectKey, runs.listRuns(projectKey, 100).find((run) => run.prNumber === n)!.id,
      { kind: "thread_bound", role, threadRef: threadRef(threadId), at: state.now },
    ),
    reserve: (claimId: string, maxUsd: number, threadId = "launch-" + claimId) => ledger.reserveSpend({
      projectKey, threadRef: threadRef(threadId), claimId, planDigest: "plan", maxUsd, kind: "investigation",
    }),
    /** One priced turn. `started` can precede the time its usage arrived. */
    usage(threadId: string, usd: number, at = state.now, { parent, started = at }: { parent?: string; started?: number } = {}) {
      const id = `${threadId}-${++line}-${at}-${Math.random()}`;
      db.raw.prepare(`INSERT INTO thread_usage_turns (usage_turn_id, provider, backend, thread_id, turn_id, started_at, observed_at, updated_at)
        VALUES (?, 'openai', 'codex', ?, ?, ?, ?, ?)`).run(id, threadId, id, started, at, at);
      const micros = Math.round(usd * 1_000_000);
      db.raw.prepare(`INSERT INTO thread_usage_lines (
        usage_line_id, usage_turn_id, backend, thread_id, parent_thread_id, turn_id, provider, currency, source, scope, status, price_status,
        created_at, updated_at, input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens, reasoning_output_tokens,
        total_tokens, uncached_input_cost_micros, cached_input_cost_micros, output_cost_micros, total_cost_micros
      ) VALUES (?, ?, 'codex', ?, ?, ?, 'openai', 'USD', 'live', 'turn', 'finalized', 'priced', ?, ?, 1, 0, 1, 0, 0, 1, ?, 0, 0, ?)`)
        .run(id, id, threadId, parent ?? null, id, at, at, micros, micros);
      db.raw.prepare(`INSERT INTO thread_pricing_summaries (provider, backend, thread_id, currency, usage_line_count, priced_usage_line_count,
        unpriced_usage_line_count, input_tokens, cached_input_tokens, uncached_input_tokens, output_tokens, reasoning_output_tokens,
        total_tokens, total_cost_micros, updated_at) VALUES ('openai', 'codex', ?, 'USD', 1, 1, 0, 1, 0, 1, 0, 0, 1, ?, ?)
        ON CONFLICT DO UPDATE SET total_cost_micros = total_cost_micros + excluded.total_cost_micros`).run(parent ?? threadId, micros, at);
    },
  };
}

type Machine = ReturnType<typeof machine>;

/** Three imported PRs. Two link one thread and a third links another, all of whose usage is from the day before. */
async function report(m: Machine) {
  m.usage("shared", 26.9184, T0 - 3 * HOUR);
  m.usage("other", 15.2151, T0 - 5 * HOUR);
  m.state.links = new Map([[1, "shared"], [2, "shared"], [3, "other"]]);
  for (const n of [1, 2, 3]) await m.attach(n);
}

/** What 1.6.43 stored: each linked thread's lifetime total as the run's own spend. */
function misattribute(m: Machine) {
  for (const [n, usd] of [[1, 26.9184], [2, 26.9184], [3, 15.2151]] as const) {
    const run = m.run(n);
    m.runs.saveRunAndObserveEntries(run.revision, { ...run, spendUsd: usd, revision: run.revision + 1 }, []);
  }
}

describe("Factory daily budget", () => {
  it("starts a new UTC day at $0 when imported PRs link threads with prior usage, and agrees after a $35 reservation", async () => {
    const m = machine();
    cleanups.push(() => m.db.close());
    await report(m);
    // Before the fix this read $69.05 of $60, while setup read $0.
    const before = await m.snapshot();
    expect(before.budget).toMatchObject({ spentUsd: 0, heldUsd: 0, usedUsd: 0, limitUsd: 60, remainingUsd: 60 });
    expect(before.todaySpendUsd).toBe(m.today().usedUsd);
    // The linked threads' price is still shown, apart from the budget.
    expect(before.runs.map((run) => [run.prNumber, run.spendUsd, run.linkedThreadEstimateUsd]).sort())
      .toEqual([[1, 0, 26.9184], [2, 0, 26.9184], [3, 0, 15.2151]]);

    await m.reserve("investigation", 35);
    const after = await m.snapshot();
    expect(after.budget).toMatchObject({ spentUsd: 0, heldUsd: 35, usedUsd: 35, remainingUsd: 25 });
    expect(after.todaySpendUsd).toBe(35);
    expect(m.ledger.remaining(projectKey, 60)).toBe(25);
    await expect(m.reserve("second", 35)).rejects.toThrow("Factory daily budget exceeded");
    await m.reserve("third", 25);
    expect((await m.snapshot()).budget).toMatchObject({ heldUsd: 60, remainingUsd: 0 });
  });

  it("corrects totals a previous version stored, keeps its reservations, and releases a pause they caused", async () => {
    const { dbPath, tempDir } = createTempStateDb("factory-day-budget-");
    cleanups.push(() => removeTempStateDbDir(tempDir));
    const enforce = "---\nautopilot:\n  mode: enforce\nverify:\n  commands: [pnpm test]\n---\n";
    let m = machine(StateDb.open(dbPath), { markdown: enforce });
    await report(m);
    await m.reserve("held", 35);
    await (await m.reserve("settled", 10))(4);
    misattribute(m);
    const [blocked] = m.runs.listRuns(projectKey, 100).filter((run) => run.prNumber === 1);
    m.runs.saveRunAndObserveEntries(blocked!.revision, {
      ...blocked!, revision: blocked!.revision + 1, status: "needs_you", stage: "verify",
      blockerKind: "spend_cap", blockerReason: "Daily spend cap reached ($69.05 of $60.00)",
    }, []);
    const charges = m.db.raw.prepare("SELECT * FROM factory_launch_spend ORDER BY claim").all();
    m.db.close();

    m = machine(StateDb.open(dbPath), { markdown: enforce });
    m.state.links = new Map([[1, "shared"], [2, "shared"], [3, "other"]]);
    const snapshot = await m.snapshot();
    expect(snapshot.budget).toMatchObject({ spentUsd: 4, heldUsd: 35, usedUsd: 39, remainingUsd: 21 });
    expect(snapshot.runs.every((run) => run.spendUsd === 0)).toBe(true);
    expect(m.db.raw.prepare("SELECT * FROM factory_launch_spend ORDER BY claim").all()).toEqual(charges);
    // The next observation of the PR re-reads the cap.
    await m.runtime.command({ action: "attach_pr", projectKey, repository, repositoryId: "repo", prNumber: 1, title: "PR 1",
      url: prUrl(1), headOid: head(1), baseOid: base, checksState: "passed" });
    expect(m.run(1).blockerKind).not.toBe("spend_cap");
    m.db.close();
  });

  it("stops Autopilot, the ledger and the remaining balance at the same amount", async () => {
    const m = machine(undefined, { markdown: "---\nautopilot:\n  mode: enforce\n  daily_spend_usd: 40\nverify:\n  commands: [pnpm test]\n---\n" });
    cleanups.push(() => m.db.close());
    await m.attach(1);
    m.bind(1, "builder", "factory-builder");
    m.usage("factory-builder", 6);
    await m.reserve("held", 34);
    expect((await m.snapshot()).budget).toMatchObject({ spentUsd: 6, heldUsd: 34, usedUsd: 40, remainingUsd: 0 });
    // Neither part reaches $40 alone. Before, each gate saw only its own part.
    await expect(m.reserve("more", 0.01)).rejects.toThrow("Factory daily budget exceeded");
    await m.attach(2);
    expect(m.run(2)).toMatchObject({ blockerKind: "spend_cap", blockerReason: "Daily spend cap reached ($40.00 of $40.00)" });
    m.state.now += DAY;
    await m.attach(3);
    expect(m.run(3).blockerKind).not.toBe("spend_cap");
    await m.reserve("tomorrow", 40);
  });

  it("applies a limit change to runs that started under the old one", async () => {
    const limits = { markdown: "---\nautopilot:\n  mode: enforce\nverify:\n  commands: [pnpm test]\n---\n", fleetUsd: undefined as number | undefined };
    const m = machine(undefined, limits);
    cleanups.push(() => m.db.close());
    await m.attach(1);
    await m.reserve("held", 20);
    limits.fleetUsd = 20;
    expect((await m.snapshot()).budget).toMatchObject({ limitUsd: 20, remainingUsd: 0 });
    await m.attach(2);
    expect(m.run(2).blockerReason).toBe("Daily spend cap reached ($20.00 of $20.00)");
  });

  it("explains why $500 in Project setup enforces $60", async () => {
    const cases = [
      [{ setupUsd: 500 }, 60, "PwrAgent’s default stops at $60.00"],
      [{ setupUsd: 500, markdown: "---\nautopilot:\n  daily_spend_usd: 60\n---\n" }, 60, "repository policy stops at $60.00"],
      [{ setupUsd: 500, machineUsd: 60 }, 60, "this machine stops at $60.00"],
      [{ setupUsd: 500, machineUsd: 500, fleetUsd: 60 }, 60, "the fleet share stops at $60.00"],
      [{ setupUsd: 500, machineUsd: 500 }, 500, undefined],
      [{ setupUsd: 20 }, 20, undefined],
    ] as const;
    for (const [options, limitUsd, note] of cases) {
      const m = machine(undefined, options);
      const { budget, dailySpendCapUsd } = await m.snapshot();
      m.db.close();
      expect({ limitUsd: budget?.limitUsd, dailySpendCapUsd }).toEqual({ limitUsd, dailySpendCapUsd: limitUsd });
      if (note) expect(factoryDailyLimitNote(budget!.limits)).toContain("Project setup allows $500.00, but " + note);
      else expect(factoryDailyLimitNote(budget!.limits)).toBeUndefined();
    }
  });

  it("counts a thread's launch turns once when Autopilot also uses the thread", async () => {
    const m = machine();
    cleanups.push(() => m.db.close());
    await m.attach(1);
    m.bind(1, "steward", "both");
    await m.reserve("held", 10, "both");
    m.usage("both", 4);
    expect(m.today()).toMatchObject({ spentUsd: 0, heldUsd: 10 });
    m.usage("both", 9);
    // $13 of usage, of which the reservation covers $10.
    expect(m.today()).toMatchObject({ spentUsd: 3, heldUsd: 10, usedUsd: 13 });
  });

  it("dates a turn by when it started and counts a subagent's usage once", async () => {
    const m = machine();
    cleanups.push(() => m.db.close());
    await m.attach(1);
    m.bind(1, "builder", "parent");
    m.bind(1, "verifier", "child");
    m.usage("parent", 5, T0, { started: T0 - HOUR });
    expect(m.today().usedUsd).toBe(0);
    m.usage("child", 2, T0, { parent: "parent" });
    m.usage("grandchild", 1, T0, { parent: "parent" });
    expect(m.today().usedUsd).toBe(3);
  });

  it("keeps the cost of a role's earlier threads when a new head replaces them", async () => {
    const m = machine();
    cleanups.push(() => m.db.close());
    await m.attach(1);
    for (const n of [1, 2, 3]) {
      m.bind(1, "verifier", "verifier-" + n);
      m.usage("verifier-" + n, 20);
      expect(m.today().usedUsd).toBe(20 * n);
    }
    await expect(m.reserve("more", 1)).rejects.toThrow("Factory daily budget exceeded");
  });

  it("puts a turn that starts just after midnight in the right day", async () => {
    const midnight = Date.UTC(2026, 11, 27);
    const m = machine(undefined, { now: midnight - 1_000 });
    cleanups.push(() => m.db.close());
    await m.attach(1);
    m.bind(1, "steward", "both");
    await m.reserve("crossing", 10, "both");
    m.state.now = midnight + 2_000;
    m.usage("both", 4);
    // Yesterday's reservation already holds this turn.
    expect(m.today().usedUsd).toBe(0);
    m.usage("both", 3, midnight + HOUR);
    expect(m.today().usedUsd).toBe(3);

    // The run was last updated yesterday, and this turn has no reservation.
    m.state.now = midnight - 1_000;
    await m.attach(2);
    m.bind(2, "steward", "alone");
    m.state.now = midnight + 2 * HOUR;
    m.usage("alone", 5, midnight + 2_000);
    expect(m.today().usedUsd).toBe(8);
  });

  it("finds today's cost without scanning a project's history", () => {
    const m = machine();
    cleanups.push(() => m.db.close());
    const plan = (sql: string, ...args: unknown[]) =>
      (m.db.raw.prepare("EXPLAIN QUERY PLAN " + sql).all(...args) as { detail: string }[]).map((row) => row.detail).join("\n");
    expect(plan("SELECT run_json FROM factory_autopilot_runs WHERE project_key = ? AND updated_at >= ? ORDER BY updated_at DESC", "p", 1))
      .toMatch(/SEARCH .*idx_factory_autopilot_runs_project \(project_key=\? AND updated_at>\?\)/);
    expect(plan("SELECT thread FROM factory_launch_spend INDEXED BY factory_launch_spend_day WHERE project = ? AND day BETWEEN ? AND ?", "p", 1, 2))
      .toMatch(/SEARCH .*factory_launch_spend_day \(project=\? AND day>\? AND day<\?\)/);
  });

  /**
   * The oracle is a list of what happened. It never looks at runs: the cost of
   * a day is what Factory's own threads used in turns started that day, plus
   * each launch claim reserved that day at its final or held amount.
   */
  it("matches the day's events through links, reimports, retries, merges, restarts and midnight", async () => {
    const op = fc.oneof(
      fc.record({ kind: fc.constant("operator" as const), thread: fc.integer({ min: 0, max: 1 }), cents: fc.integer({ min: 1, max: 4000 }) }),
      fc.record({ kind: fc.constant("factory" as const), pr: fc.integer({ min: 1, max: 3 }), thread: fc.integer({ min: 0, max: 1 }),
        role: fc.constantFrom("builder" as const, "verifier" as const, "steward" as const), cents: fc.integer({ min: 1, max: 900 }) }),
      fc.record({ kind: fc.constant("reserve" as const), claim: fc.integer({ min: 0, max: 5 }), cents: fc.integer({ min: 1, max: 3500 }) }),
      fc.record({ kind: fc.constant("settle" as const), claim: fc.integer({ min: 0, max: 5 }), percent: fc.integer({ min: 0, max: 100 }) }),
      fc.record({ kind: fc.constant("reimport" as const), pr: fc.integer({ min: 1, max: 3 }) }),
      fc.record({ kind: fc.constant("merge" as const), pr: fc.integer({ min: 1, max: 3 }) }),
      fc.record({ kind: fc.constant("legacy" as const) }),
      fc.record({ kind: fc.constant("restart" as const) }),
      fc.record({ kind: fc.constant("wait" as const), hours: fc.integer({ min: 1, max: 30 }) }),
    );
    await fc.assert(fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 14 }), async (ops) => {
      let m = machine();
      const costs: { at: number; cents: number }[] = [];
      const claims = new Map<number, { cost: { at: number; cents: number }; settle: (usd: number) => Promise<void>; settled?: true }>();
      const day = (at: number) => Math.floor(at / DAY);
      const spent = () => costs.filter((cost) => day(cost.at) === day(m.state.now)).reduce((sum, cost) => sum + cost.cents, 0);
      try {
        await report(m);
        for (const step of ops) {
          m.state.now += 60_000;
          if (step.kind === "operator") m.usage(step.thread ? "other" : "shared", step.cents / 100);
          if (step.kind === "factory") {
            m.bind(step.pr, step.role, "factory-" + step.thread);
            // A dispatch always moves its run forward.
            const run: FactoryRun = m.run(step.pr);
            m.runs.saveRunAndObserveEntries(run.revision, { ...run, revision: run.revision + 1, updatedAt: m.state.now }, []);
            m.usage("factory-" + step.thread, step.cents / 100);
            costs.push({ at: m.state.now, cents: step.cents });
          }
          if (step.kind === "reserve") {
            const admitted = !claims.has(step.claim) && spent() + step.cents <= 6000;
            const settle = await m.reserve(String(step.claim), step.cents / 100).catch(() => undefined);
            expect(Boolean(settle)).toBe(admitted);
            if (settle) {
              const cost = { at: m.state.now, cents: step.cents };
              costs.push(cost);
              claims.set(step.claim, { cost, settle });
            }
          }
          const claim = step.kind === "settle" ? claims.get(step.claim) : undefined;
          if (step.kind === "settle" && claim && !claim.settled) {
            claim.cost.cents = Math.floor(claim.cost.cents * step.percent / 100);
            claim.settled = true;
            await claim.settle(claim.cost.cents / 100);
          }
          if (step.kind === "reimport") await m.attach(step.pr);
          if (step.kind === "merge") await m.attach(step.pr, "merged");
          if (step.kind === "legacy") misattribute(m);
          if (step.kind === "restart") {
            const { now, links } = m.state;
            m = machine(m.db, { now });
            m.state.links = links;
          }
          if (step.kind === "wait") m.state.now += step.hours * HOUR;

          const { budget, todaySpendUsd } = await m.snapshot();
          const used = spent();
          expect(Math.round(budget!.usedUsd * 100)).toBe(used);
          expect(todaySpendUsd).toBe(budget!.usedUsd);
          expect(budget!.usedUsd).toBeCloseTo(budget!.spentUsd + budget!.heldUsd, 6);
          expect(Math.round(m.ledger.remaining(projectKey, budget!.limitUsd) * 100)).toBe(Math.max(0, 6000 - used));
          expect(Math.round(budget!.remainingUsd * 100)).toBe(Math.max(0, 6000 - used));
        }
      } finally {
        m.db.close();
      }
    }), { numRuns: 40 });
  });
});

it("keeps a run's reported cost dated without an owner's cost reader", () => {
  const db = openInMemoryStateDb();
  cleanups.push(() => db.close());
  const store = new SqliteFactoryAutopilotStore(db);
  let now = T0;
  const engine = new FactoryAutopilotEngine(store, { now: () => now });
  const policy = defaultFactoryPolicy(missingPolicy);
  const run = createManualPrRun({ projectKey, repository, repositoryId: "repo", prNumber: 9, title: "PR 9", url: prUrl(9), policy,
    headOid: head(9), baseOid: base, lifecycle: "open", now });
  store.saveRunAndObserveEntries(undefined, run, []);
  engine.applyEvent(projectKey, run.id, { kind: "verifier_completed", headOid: head(9), passed: true, artifacts: [], detail: "ok", spendUsd: 2, at: now });
  const read = () => engine.readProjectSnapshot({ projectKey, repository, policy, policyWarnings: [] });
  expect(read().todaySpendUsd).toBe(2);
  now += DAY;
  expect(read()).toMatchObject({ todaySpendUsd: 0, observeSummary: { spendUsd: 2 } });
});
