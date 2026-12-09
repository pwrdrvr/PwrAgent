import fc from "fast-check";
import { expect, it } from "vitest";
import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";
import {
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopSnapshot,
} from "@pwragent/shared/factory-delivery-loop";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const projectKey = "directory:/example/aster";
const firstProject = "P-AST-1";
const otherProject = "P-AST-2";

async function replayOverlappingReads(
  scheduler: fc.Scheduler,
  projects: readonly (string | null)[],
  readersPerScope: number,
  enroll = false,
) {
  const clock = createSimulatedClock();
  let config = defaultFactoryDeliveryLoopConfig(projectKey, {
    linearTeamKey: "AST", linearProjectId: firstProject, now: clock.now(),
  });
  const store: FactoryDeliveryLoopStore = {
    readConfig: () => config,
    updateConfig: (_key, update) => {
      const next = update(config);
      const changed = next !== config;
      config = next;
      return { config, changed };
    },
    saveConfig: (next) => { config = next; return true; },
    listIssues: () => [],
    saveIssuesBatch: () => 0,
  };
  const queries: Array<string | null | undefined> = [];
  const runtime = createFactoryDeliveryLoopRuntime({
    store,
    leaseHeld: () => true,
    now: clock.now,
    syncProjectIssues: ({ config: requested }) => {
      queries.push(requested.linearProjectId);
      // Distinct generations can see a changed count even for the same project.
      const todo = queries.length;
      return scheduler.schedule(Promise.resolve({
        issues: [], fetchedLinearIssueIds: new Set<string>(),
        linearIssueCounts: { todo, otherStatuses: [], truncated: false },
      }), `Linear read ${todo}`);
    },
  });
  const expectedQueries: Array<string | null> = [];
  const outstanding: Promise<FactoryDeliveryLoopSnapshot>[] = [];
  let completed = 0;
  let lastScope: string | null | undefined;
  try {
    for (const next of [firstProject, ...projects]) {
      if (lastScope !== next) {
        expectedQueries.push(next);
        if (enroll && next !== null) await runtime.enrollDryRun({ projectKey, linearProjectId: next });
        else await runtime.command({ action: "set_linear_scope", projectKey, linearProjectId: next });
        lastScope = next;
      }
      for (let i = 0; i < readersPerScope; i += 1) {
        outstanding.push(runtime.command({ action: "snapshot", projectKey, refresh: true })
          .finally(() => { completed += 1; }));
      }
      // Let this batch reach the provider while leaving its completions parked.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    await drainSchedulerUntil(scheduler, () => completed === outstanding.length);
    const latest = (await Promise.all(outstanding)).slice(-readersPerScope);
    // Overlap shares one provider read within a generation. Leaving and
    // returning to a scope needs a fresh read even when its config matches.
    expect(queries).toEqual(expectedQueries);
    expect(latest.map((snapshot) => snapshot.linearIssueCounts?.todo))
      .toEqual(Array.from({ length: readersPerScope }, () => expectedQueries.length));
    const cached = await runtime.command({ action: "snapshot", projectKey });
    expect(cached.linearIssueCounts?.todo).toBe(expectedQueries.length);
  } finally {
    runtime.stop();
    clock.restore();
  }
}

it.each([false, true])("counterexample: an earlier pending read cannot satisfy a new scope generation (enroll=%s)", async (enroll) => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), (scheduler) =>
    replayOverlappingReads(scheduler, [otherProject, firstProject], 4, enroll),
  ), { numRuns: 1 });
});

it("coalesces overlapping snapshots exactly once per scope generation regardless of completion order", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(),
    fc.array(fc.constantFrom(firstProject, otherProject, null), { minLength: 2, maxLength: 8 }),
    fc.constantFrom(1, 2, 4, 8),
    fc.boolean(),
    replayOverlappingReads,
  ), { numRuns: dstRunCount(12) });
});
