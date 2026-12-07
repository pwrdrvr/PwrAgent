import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";
import {
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
} from "@pwragent/shared/factory-delivery-loop";
import { mergeHydratedDeliveryLoopIssues } from "../factory/factory-delivery-loop-github";
import type { HydratedLinearIssue } from "../factory/factory-delivery-loop-linear";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";

function createInstrumentedMemoryStore() {
  const configs = new Map<string, FactoryDeliveryLoopConfig>();
  const issues = new Map<string, Map<string, string>>();
  let issueBatchCommits = 0;

  const store: FactoryDeliveryLoopStore = {
    readConfig: (projectKey) => configs.get(projectKey),
    listEnrolledConfigs: () => [...configs.values()].filter((cfg) => cfg.enrolled),
    updateConfig: (key, update) => {
      const current = configs.get(key);
      const config = update(current);
      configs.set(key, config);
      return { config, changed: current !== config };
    },
    saveConfig: (config) => {
      configs.set(config.projectKey, config);
      return true;
    },
    listIssues: (projectKey) => {
      const map = issues.get(projectKey);
      if (!map) return [];
      return [...map.values()].map((json) => JSON.parse(json) as FactoryDeliveryLoopIssueInput);
    },
    saveIssuesBatch: (projectKey, next) => {
      if (next.length === 0) return 0;
      let map = issues.get(projectKey);
      if (!map) {
        map = new Map<string, string>();
        issues.set(projectKey, map);
      }
      let written = 0;
      for (const item of next) {
        const serialized = JSON.stringify(item);
        if (map.get(item.id) !== serialized) {
          map.set(item.id, serialized);
          written += 1;
        }
      }
      if (written > 0) issueBatchCommits += 1;
      return written;
    },
  };

  return { store, getIssueBatchCommits: () => issueBatchCommits };
}

describe("factory-delivery-loop scheduler MBT", () => {
  it("preserves lease, interval, dry-run zero-write, single-flight, and stop invariants under arbitrary command sequences", async () => {
    type Op =
      | { kind: "lease"; held: boolean }
      | { kind: "enroll" }
      | { kind: "unenroll" }
      | { kind: "mode"; mode: "dry_run" | "live" }
      | { kind: "advance"; ms: number }
      | { kind: "sweep" }
      | { kind: "stop" };

    const opArb: fc.Arbitrary<Op> = fc.oneof(
      fc.record({ kind: fc.constant("lease" as const), held: fc.boolean() }),
      fc.constant({ kind: "enroll" as const }),
      fc.constant({ kind: "unenroll" as const }),
      fc.record({ kind: fc.constant("mode" as const), mode: fc.constantFrom("dry_run" as const, "live" as const) }),
      fc.record({ kind: fc.constant("advance" as const), ms: fc.constantFrom(5_000, 60_000, 200_000) }),
      fc.constant({ kind: "sweep" as const }),
      fc.constant({ kind: "stop" as const }),
    );

    const defaultIntervalMs = defaultFactoryDeliveryLoopConfig("directory:/example/mbt-aster").tickIntervalMs;

    await fc.assert(
      fc.asyncProperty(fc.array(opArb, { minLength: 5, maxLength: 30 }), async (ops) => {
        const projectKey = "directory:/example/mbt-aster";
        const { store, getIssueBatchCommits } = createInstrumentedMemoryStore();
        let clock = 1_790_000_000_000;
        let leaseHeld = true;
        let enrolled = false;
        let mode: "dry_run" | "live" = "dry_run";
        let stopped = false;
        let lastRunAt: number | undefined;
        let portCalls = 0;

        const baseIssue: HydratedLinearIssue = {
          id: "iss-901",
          key: "AST-901",
          title: "MBT issue",
          state: "todo",
          labels: [],
          updatedAt: clock,
          blockedBy: [],
        };

        const runtime = createFactoryDeliveryLoopRuntime({
          store,
          leaseHeld: () => leaseHeld,
          syncProjectIssues: async ({ persistedIssues }) => ({
            issues: mergeHydratedDeliveryLoopIssues({
              linearIssues: [{ ...baseIssue }],
              pullRequests: [],
              persistedIssues,
              now: clock,
            }),
          }),
          ports: {
            dispatchTask: async () => {
              expect(leaseHeld).toBe(true);
              expect(enrolled).toBe(true);
              expect(mode).toBe("live");
              expect(stopped).toBe(false);
              portCalls += 1;
              return { taskId: `task-${portCalls}` };
            },
            transitionIssueState: async ({ nextState }) => {
              expect(leaseHeld).toBe(true);
              expect(mode).toBe("live");
              baseIssue.state = nextState;
            },
          },
          now: () => clock,
        });

        for (const op of ops) {
          switch (op.kind) {
            case "lease":
              leaseHeld = op.held;
              break;
            case "enroll":
              if (leaseHeld) {
                await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
                enrolled = true;
                mode = "dry_run";
                lastRunAt = undefined;
              } else {
                await expect(runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" })).rejects.toThrow();
              }
              break;
            case "unenroll":
              if (leaseHeld) {
                await runtime.command({ action: "set_enrolled", projectKey, enrolled: false });
                enrolled = false;
                lastRunAt = undefined;
              }
              break;
            case "mode":
              if (leaseHeld && (op.mode === "dry_run" || enrolled)) {
                await runtime.command({ action: "set_mode", projectKey, mode: op.mode });
                mode = op.mode;
                lastRunAt = undefined;
              } else {
                await expect(runtime.command({ action: "set_mode", projectKey, mode: op.mode })).rejects.toThrow();
              }
              break;
            case "advance":
              clock += op.ms;
              break;
            case "stop":
              runtime.stop();
              stopped = true;
              break;
            case "sweep": {
              const beforePorts = portCalls;
              const beforeCommits = getIssueBatchCommits();
              const evaluated = await runtime.runScheduledSweep();
              const commitDelta = getIssueBatchCommits() - beforeCommits;
              if (stopped || !leaseHeld) {
                expect(evaluated).toBe(0);
                expect(portCalls).toBe(beforePorts);
                expect(commitDelta).toBe(0);
              } else if (enrolled) {
                const due = lastRunAt === undefined || clock - lastRunAt >= defaultIntervalMs;
                if (!due) {
                  expect(evaluated).toBe(0);
                  expect(portCalls).toBe(beforePorts);
                  expect(commitDelta).toBe(0);
                } else {
                  expect(evaluated).toBe(1);
                  lastRunAt = clock;
                }
                if (mode === "dry_run") {
                  expect(portCalls).toBe(beforePorts);
                  expect(commitDelta).toBe(0);
                }
              } else {
                expect(evaluated).toBe(0);
                expect(commitDelta).toBe(0);
              }
              break;
            }
          }
        }
        runtime.stop();
      }),
      { numRuns: 60 },
    );
  });

  it("enforces single-flight locking across overlapping scheduled sweeps and manual evaluate_tick calls", async () => {
    const projectKey = "directory:/example/single-flight";
    const { store } = createInstrumentedMemoryStore();
    let syncCalls = 0;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      syncProjectIssues: async ({ persistedIssues }) => {
        syncCalls += 1;
        if (syncCalls === 1) await firstGate;
        return { issues: [...persistedIssues], fullLinearSync: true };
      },
      ports: { dispatchTask: async () => undefined },
      now: () => 1_790_000_000_000,
    });

    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
    const firstSweep = runtime.runScheduledSweep();

    // Overlapping scheduled sweep skips the in-flight project; manual evaluate_tick rejects cleanly.
    expect(await runtime.runScheduledSweep()).toBe(0);
    await expect(runtime.command({ action: "evaluate_tick", projectKey })).rejects.toThrow("already running");
    expect(syncCalls).toBe(1);

    releaseFirst();
    expect(await firstSweep).toBe(1);
    runtime.stop();
  });
});
