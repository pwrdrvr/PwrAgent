import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";
import { buildThreadIdentityKey } from "@pwragent/shared/contracts/navigation";
import { SqliteFactoryLaunchSpendStore } from "@pwragent/sqlite-storage/factory-launch-spend-store";
import { createFactoryLaunchRecovery } from "../factory-launch-recovery";
import { factoryLaunchSpend } from "../factory/factory-launch-spend";
import { PrAutoDispatchCoordinator } from "../pr-status/pr-auto-dispatch";
import { createFactoryRecoveryStorage } from "../storage/factory-recovery-storage";
import { SqliteOverlayStore } from "../state/overlay-store-sqlite";
import { fixture } from "./helpers/factory-recovery";
import { openInMemoryStateDb } from "./sqlite-test-utils";

afterEach(() => { vi.useRealTimers(); });

const SECOND = 1_000;
const HOUR = 3_600_000;
type Op = { kind: "poll" | "refresh" | "restart" | "pause" | "unpause" } | { kind: "advance"; ms: number }
  | { kind: "limit" | "turn"; usd: number };
interface Scenario { cause: "transient" | "regression" | "conflict"; limit: number; turn: number; steps: Op[] }

/** Real queue, SQLite claims and budget, recovery engine and ledger. CI, the provider and Git take a second each. */
async function replay({ cause, limit, turn, steps }: Scenario) {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
  const db = openInMemoryStateDb();
  const store = new SqliteOverlayStore(db);
  const f = fixture();
  const { pr } = f.event;
  const identity = { backend: f.event.backend, threadId: f.event.threadId };
  await store.setThreadPrAutoDispatchEnabled({ ...identity, enabled: true });
  f.set(cause === "conflict" ? "regression" : cause);
  pr.mergeState = cause === "conflict" ? "conflicting" : "mergeable";
  Object.assign(f.automation, { spendUsd: limit, turnMaxUsd: turn });
  let paused = false;
  let running = 0;
  let process = 0;
  /** A restart during an attempt leaves its outcome unknown, so a person decides. */
  let interrupted = false;
  const step = async <T>(value: T) => {
    const mine = process;
    await new Promise((resolve) => setTimeout(resolve, SECOND));
    // Nothing continues in a process that ended.
    if (mine !== process) await new Promise(() => {});
    return value;
  };
  const ledger = factoryLaunchSpend(new SqliteFactoryLaunchSpendStore(db), async () => f.automation, Date.now);
  const { check } = f.deps;
  f.deps.now = Date.now;
  f.deps.store = createFactoryRecoveryStorage(db);
  f.deps.readAutomation = async () => step(paused ? undefined : structuredClone(f.automation));
  f.deps.check = async (...input) => step(await check(...input));
  f.deps.reserveSpend = async (request) => ledger.reserveSpend(await step(request));
  f.deps.classify = async ({ event, automation, claimId, reserved, authorize }) => {
    await authorize();
    await ledger.reserveSpend({ projectKey: event.projectKey, threadRef: event.threadRef, claimId, planDigest: automation.planDigest, maxUsd: 0.1, kind: "decision" });
    reserved("jev-test", 0.1);
    return step({ answers: [{ choice: cause }] });
  };
  f.deps.conflict = async ({ recovery }) => {
    await recovery!.admitTurn("strong", "codex");
    f.effects.push("resolver");
    await step(undefined);
    await recovery!.verify("/detached", f.candidate);
    f.effects.push("push/resolved");
    return "ok";
  };
  const sent = () => f.effects.filter((effect) => effect === "retry" || effect.startsWith("push"));
  const worked = () => f.effects.some((effect) => /^(retry|repair|resolver|push)/.test(effect));
  const budgetConfig = { capacity: 5, refillPerMinute: 0, pauseWhenEmpty: false };

  function start() {
    const engine = createFactoryLaunchRecovery(f.deps);
    const coordinator = new PrAutoDispatchCoordinator({
      store, registry: { submitTurnIfIdle: async () => { throw new Error("Recovery never falls through to a wake"); } },
      getCurrentPr: () => pr, isPrAttached: () => true, getBudgetConfig: () => budgetConfig, now: Date.now,
      handsOff: () => paused ? "PR Late recovery held while automation is paused." : undefined,
      // The service's route, without its lookups.
      recovery: () => {
        const receipt = engine.receipt(pr);
        return async (canAdmit, claimWorkspace) => {
          if (receipt && !receipt.wait) return "PR Late already claimed this head.";
          running++;
          const result = await engine.handle({ ...f.event, canAdmit, claimWorkspace }).finally(() => { running--; });
          return result?.wait ? { waiting: "waiting" } : result && result.phase;
        };
      },
    });
    return { engine, coordinator };
  }
  let live = start();
  const poll = async (operatorInitiated = false) => {
    const { engine, coordinator } = live;
    const receipt = engine.receipt(pr);
    const over = receipt?.wait && await engine.resumable(f.event, operatorInitiated);
    if (live.engine !== engine || (receipt && !over)) return;
    await coordinator.handleStatusSnapshot({ pr, threadKeys: [buildThreadIdentityKey(identity.backend, identity.threadId)],
      observedAt: Date.now(), backgroundPollingEnabled: true, operatorInitiated });
  };
  const errors: unknown[] = [];
  const spawn = (work: Promise<unknown>) => { void work.catch((error: unknown) => errors.push(error)); };
  function verify() {
    expect(errors).toEqual([]);
    expect(sent().length).toBeLessThanOrEqual(1);
    const claims = db.raw.prepare("SELECT status FROM pr_auto_dispatch_claims").pluck().all();
    const attempts = db.raw.prepare("SELECT attempt_count FROM pr_auto_dispatch_incidents").pluck().all() as number[];
    if (!running && !interrupted && live.engine.receipt(pr)?.wait && claims.every((status) => status === "deferred")) {
      // Waiting costs neither an attempt nor a repair from the Auto-fix budget.
      expect(attempts.every((count) => count === 0)).toBe(true);
    }
  }
  try {
    spawn(poll());
    await vi.advanceTimersByTimeAsync(5 * SECOND);
    for (const op of steps) {
      if (op.kind === "poll" || op.kind === "refresh") spawn(poll(op.kind === "refresh"));
      else if (op.kind === "advance") await vi.advanceTimersByTimeAsync(op.ms);
      else if (op.kind === "limit") f.automation.spendUsd = op.usd;
      else if (op.kind === "turn") f.automation.turnMaxUsd = op.usd;
      else if (op.kind === "pause" || op.kind === "unpause") paused = op.kind === "pause";
      else {
        if (running) interrupted = true;
        process++;
        running = 0;
        live.coordinator.close();
        live = start();
        spawn(live.coordinator.resume());
      }
      await vi.advanceTimersByTimeAsync(0);
      verify();
    }
    // The operator resumes the project, raises the limit and lets it poll.
    await vi.advanceTimersByTimeAsync(10 * 60 * SECOND);
    paused = false;
    f.automation.spendUsd = 1_000;
    for (let round = 0; round < 8 && !sent().length; round++) {
      spawn(poll());
      await vi.advanceTimersByTimeAsync(6 * 60 * SECOND);
      verify();
    }
    const receipt = live.engine.receipt(pr);
    const person = interrupted || (receipt?.phase === "held" && !receipt.wait && (worked() || /changed|busy/i.test(receipt.detail)));
    expect({ sent: sent().length, person, receipt }).toEqual({ sent: person ? expect.any(Number) : 1, person, receipt });
  } finally {
    process++;
    live.coordinator.close();
    db.close();
    vi.useRealTimers();
  }
}

const usd = fc.constantFrom(0.05, 0.5, 1, 1.1, 2, 3);
const op: fc.Arbitrary<Op> = fc.oneof(
  { weight: 5, arbitrary: fc.constantFrom(SECOND, 3 * SECOND, 31 * SECOND, 40 * SECOND, HOUR, 24 * HOUR).map((ms): Op => ({ kind: "advance", ms })) },
  { weight: 4, arbitrary: fc.constantFrom<Op>({ kind: "poll" }, { kind: "poll" }, { kind: "refresh" }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constantFrom("limit" as const, "limit" as const, "turn" as const), usd }) },
  { weight: 1, arbitrary: fc.constantFrom<Op>({ kind: "restart" }, { kind: "pause" }, { kind: "unpause" }) },
);
const scenario: fc.Arbitrary<Scenario> = fc.record({
  cause: fc.constantFrom("transient" as const, "regression" as const, "conflict" as const), limit: usd, turn: usd,
  steps: fc.array(op, { minLength: 1, maxLength: 20, size: "max" }),
});

const later: Op = { kind: "advance", ms: 40 * SECOND };
it.each<[string, Scenario]>([
  ["a conflict until the limit is raised", { cause: "conflict", limit: 0.5, turn: 1, steps: [later, later, { kind: "limit", usd: 0.05 }, { kind: "poll" }, later] }],
  ["a failed check until the next day", { cause: "regression", limit: 1, turn: 1, steps: [later, { kind: "advance", ms: 24 * HOUR }, { kind: "poll" }, later] }],
  ["a failed check while the project is paused past midnight", { cause: "regression", limit: 1, turn: 1,
    steps: [later, { kind: "pause" }, { kind: "advance", ms: 24 * HOUR }, { kind: "poll" }, later, { kind: "restart" }, { kind: "poll" }] }],
])("holds %s without spending an attempt", (_name, scenario) => replay(scenario));

it("a repair that waits for the daily limit keeps its place in the queue and is sent once", async () => {
  await fc.assert(fc.asyncProperty(scenario, replay), { numRuns: 5 });
});
