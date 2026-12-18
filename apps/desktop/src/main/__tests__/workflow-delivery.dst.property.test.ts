import fc from "fast-check";
import { expect, it } from "vitest";
import type { WorkflowGraphStore } from "@pwragent/sqlite-storage/workflow-graph-store";
import type { WorkflowDelivery } from "../storage/desktop-workflow-graph-storage";
import type { DesktopBackendRegistry } from "../app-server/backend-registry";
import type { ScriptService } from "../scripts/script-service";
import { AutomationScheduler, type AutomationSchedulerOptions } from "../automations/automation-scheduler";
import { WorkflowService } from "../workflows/workflow-service";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const minute = 60000;
const start = 1_700_000_000_000;

// Race an overdue timer and owner re-arms with a clock adjustment. The store
// models only the synchronous compare-and-swap.
async function replay(scheduler: fc.Scheduler, change: number | "restart", overlap: number, size = 1) {
  const clock = createSimulatedClock(start);
  const deadlines = Array<number>(size).fill(start);
  const claims: { due: number; at: number; next: number }[] = [];
  let checks = 0;
  const setup: Pick<WorkflowGraphStore["setup"], "next" | "due" | "admitDelivery"> = {
    next: () => Math.min(...deadlines),
    due: now => deadlines.flatMap((due, i): WorkflowDelivery[] => due > now ? [] : [{
      scope: JSON.stringify(["codex", String(i)]), slug: "sample", revision: 1, next_at: due, turn_id: null,
    }]),
    admitDelivery(actor, row, nextAt) {
      const index = Number(actor.threadId);
      const due = deadlines[index]!;
      if (due !== row.next_at) return;
      const next = nextAt({ kind: "schedule", enabled: true, input: {},
        schedule: { kind: "interval", unit: "minutes", every: 1 } });
      claims.push({ due, at: clock.now(), next });
      deadlines[index] = next;
      return undefined;
    },
  };
  const host = {
    resolveAgentCallerExecutionMode() {
      checks++;
      return scheduler.schedule(Promise.resolve("full-access"), "permission");
    },
    getThreadAgentMetadata: () => scheduler.schedule(Promise.resolve({ name: "Agent" }), "designation"),
  } as unknown as DesktopBackendRegistry;
  const owner = new WorkflowService(host, async () => ({ state: "waiting" }), () => false, String,
    { setup } as WorkflowGraphStore, {} as ScriptService);
  const timers = new AutomationScheduler({
    workflows: () => owner.schedules, now: clock.now,
    setTimer: () => ({ unref() {} }), clearTimer: () => {},
    store: { listAutomations: () => [], listEnabledDueAutomations: () => [], listDailyLimitPausedAutomations: () => [] },
  } as unknown as AutomationSchedulerOptions);
  try {
    timers.start();
    let done = false;
    const passes = Array.from({ length: overlap }, () => timers.evaluateDueAutomations());
    let beforeRestart: number | undefined;
    const adjusted = scheduler.schedule(Promise.resolve(), "owner change").then(() => {
      if (change === "restart") {
        beforeRestart = claims.length;
        timers.stop();
        timers.start();
      } else if (change < 0) clock.jump(change);
      else clock.advance(change);
    });
    const settled = Promise.all([...passes, adjusted]).finally(() => { done = true; });
    await drainSchedulerUntil(scheduler, () => done);
    await settled;
    for (const { at, due, next } of claims) {
      expect(at).toBeGreaterThanOrEqual(due);
      expect(next).toBeGreaterThan(at);
      expect(next - at).toBeLessThanOrEqual(minute);
      expect((next - due) % minute).toBe(0);
    }
    if (beforeRestart !== undefined) expect(claims).toHaveLength(beforeRestart);
    if (typeof change === "number" && change >= 0) expect(claims).toHaveLength(size);
    expect(checks).toBe(size);
  } finally {
    timers.stop();
    owner.stop();
    clock.restore();
  }
}

it("coalesces windows missed during an Agent check after wake", () =>
  replay(fc.schedulerFor([2, 1, 3]), 2 * minute + 1, 1));

it("leaves a window pending when the clock goes back during an Agent check", () =>
  replay(fc.schedulerFor([2, 1, 3]), -1, 1));

it("checks each due binding once across overlapping timer callbacks", () =>
  replay(fc.schedulerFor(Array.from({ length: 25 }, (_, i) => i + 1)), 0, 3, 4));

it("fences a pending permission check when the scheduler stops and restarts", () =>
  replay(fc.schedulerFor([2, 1, 3]), "restart", 1));

it("admits only due windows and advances to the next grid point at admission", async () => {
  const change = fc.oneof(fc.constant("restart" as const), fc.integer({ min: -minute, max: 5 * minute }));
  await fc.assert(fc.asyncProperty(fc.scheduler(), change, fc.integer({ min: 1, max: 4 }),
    (scheduler, operation, overlap) => replay(scheduler, operation, overlap)), { numRuns: dstRunCount(20) });
});

it.each(["due", "next", "pending"])("keeps the regular timer armed during workflow scheduling (%s)", async failure => {
  let delay: number | undefined;
  let now = start;
  let attempts = 0;
  const permission = Promise.withResolvers<void>();
  const timers = new AutomationScheduler({
    now: () => now,
    setTimer: (_callback: () => void, ms: number) => { delay = ms; return { unref() {} }; },
    clearTimer: () => { delay = undefined; },
    workflows: () => ({
      next: () => {
        if (now >= start + minute) return undefined;
        if (failure === "next") throw new Error("database busy");
        return start;
      },
      evaluate: async () => {
        attempts++;
        if (now >= start + minute) return;
        if (failure === "pending") return permission.promise;
        throw new Error("database busy");
      },
    }),
    store: { listAutomations: () => now === start ? [{ status: "enabled", nextRunAt: start + 5000 }] : [],
      listEnabledDueAutomations: () => [], listDailyLimitPausedAutomations: () => [] },
  } as unknown as AutomationSchedulerOptions);
  timers.start();
  const evaluation = timers.evaluateDueAutomations();
  try {
    if (failure === "pending") await new Promise<void>(resolve => setImmediate(resolve));
    else await evaluation;
    expect(delay).toBe(5000);
    if (failure === "pending") return;
    const beforeRetry = attempts;
    now += 5000;
    await timers.evaluateDueAutomations();
    expect(attempts).toBe(beforeRetry);
    expect(delay).toBe(minute - 5000);
    now = start + minute;
    await timers.evaluateDueAutomations();
    expect(attempts).toBe(beforeRetry + 1);
    expect(delay).toBeUndefined();
  } finally {
    permission.resolve();
    await evaluation;
    timers.stop();
  }
});
