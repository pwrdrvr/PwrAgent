import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ThreadSubAgentStatus } from "@pwragent/shared/contracts/navigation";
import type { CodexEnvironmentActionRun } from "@pwragent/shared/contracts/normalized-app-server";
import {
  isRunningSubAgent,
  summarizeDetailsJobs,
  type DetailsJobsSectionId,
} from "../details-model";

const statuses: ThreadSubAgentStatus[] = ["running", "success", "failure", "cancelled", "blocked", "failed"];

// Few monitors and attempts, so the two lists often name the same attempt.
const subAgentsArb = fc.array(fc.record({
  monitorId: fc.constantFrom("m1", "m2", "m3", "m4"),
  attemptId: fc.option(fc.constantFrom("a1", "a2"), { nil: undefined }),
  status: fc.constantFrom(...statuses),
  task: fc.constant("task"),
  createdAt: fc.constant(1),
  updatedAt: fc.constant(1),
}), { maxLength: 6 });

const key = (subAgent: { monitorId: string; attemptId?: string }) => `${subAgent.monitorId}/${subAgent.attemptId ?? ""}`;

describe("the Jobs count", () => {
  // The navigation row carries only the owner's active projection; the full
  // list loads with the Sub-agents panel. Counting the full list alone left
  // Jobs at zero, and the spine dot dark, while sub-agents ran.
  it("counts a running sub-agent the owner projects before the full list loads", () => {
    const summary = summarizeDetailsJobs({
      terminalCount: 0,
      runs: [],
      subAgents: [],
      activeSubAgents: [{ monitorId: "m1", task: "task", status: "running", createdAt: 1, updatedAt: 1 }],
    });
    expect(summary.running).toBe(1);
    expect(summary.order[0]).toBe("subagents");
  });

  it("counts each running monitor attempt once, the full summary deciding where both name it", () => {
    fc.assert(fc.property(subAgentsArb, subAgentsArb, (full, active) => {
      // Oracle: last word per attempt, the full list after the projection.
      const latest = new Map<string, (typeof full)[number]>();
      for (const subAgent of [...active, ...full]) latest.set(key(subAgent), subAgent);
      const expected = [...latest.values()].filter(isRunningSubAgent).length;
      const summary = summarizeDetailsJobs({ terminalCount: 0, runs: [], subAgents: full, activeSubAgents: active });
      expect(summary.runningSubAgents).toBe(expected);
      expect(summary.running).toBe(expected);
    }));
  });

  // Automations reported no running state, so a run in progress left the
  // Jobs badge at zero, the spine dot dark, and Scheduled drawn last.
  it("counts a running automation run and draws Scheduled first", () => {
    const summary = summarizeDetailsJobs({
      terminalCount: 0,
      runs: [],
      subAgents: [],
      runningAutomationRuns: 1,
    });
    expect(summary.running).toBe(1);
    expect(summary.runningAutomationRuns).toBe(1);
    expect(summary.order).toEqual(["scheduled", "commands", "subagents"]);
  });

  it("counts every running job once and draws running sections first, each group in drawn order", () => {
    const drawn: DetailsJobsSectionId[] = ["commands", "subagents", "scheduled"];
    fc.assert(fc.property(
      fc.nat({ max: 3 }),
      fc.array(fc.constantFrom<CodexEnvironmentActionRun["status"]>("started", "exited", "failed"), { maxLength: 4 }),
      subAgentsArb,
      // A peer's summary is data: absent, negative or fractional counts as none.
      fc.option(fc.oneof(fc.integer({ min: -2, max: 4 }), fc.constant(1.5), fc.constant(Number.NaN)), { nil: undefined }),
      (terminalCount, runStatuses, subAgents, runningAutomationRuns) => {
        const runs = runStatuses.map((status, index): CodexEnvironmentActionRun => ({
          runId: `run-${index}`,
          actionId: "action",
          actionName: "Action",
          command: "true",
          status,
          startedAt: 1,
        }));
        const summary = summarizeDetailsJobs({ terminalCount, runs, subAgents, runningAutomationRuns });
        // Oracle, written apart from the model.
        const commands = terminalCount + runStatuses.filter((status) => status === "started").length;
        const latest = new Map<string, (typeof subAgents)[number]>();
        for (const subAgent of subAgents) latest.set(key(subAgent), subAgent);
        const agents = [...latest.values()].filter(isRunningSubAgent).length;
        const automations = typeof runningAutomationRuns === "number"
          && Number.isInteger(runningAutomationRuns)
          && runningAutomationRuns > 0
          ? runningAutomationRuns
          : 0;
        const bySection: Record<DetailsJobsSectionId, number> = {
          commands,
          subagents: agents,
          scheduled: automations,
        };
        expect(summary.runningAutomationRuns).toBe(automations);
        expect(summary.running).toBe(commands + agents + automations);
        expect([...summary.order].sort()).toEqual([...drawn].sort());
        const firstIdle = summary.order.findIndex((section) => bySection[section] === 0);
        const runningPart = firstIdle === -1 ? summary.order : summary.order.slice(0, firstIdle);
        const idlePart = firstIdle === -1 ? [] : summary.order.slice(firstIdle);
        expect(runningPart.every((section) => bySection[section] > 0)).toBe(true);
        expect(idlePart.every((section) => bySection[section] === 0)).toBe(true);
        expect(runningPart).toEqual(drawn.filter((section) => runningPart.includes(section)));
        expect(idlePart).toEqual(drawn.filter((section) => idlePart.includes(section)));
      },
    ));
  });
});
