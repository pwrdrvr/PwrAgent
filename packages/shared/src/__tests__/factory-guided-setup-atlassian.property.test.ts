import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { deriveFactoryDryRunPlan } from "../factory-guided-setup";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
  type FactoryDeliveryLoopSnapshot,
  type FactoryTrackerKind,
} from "../factory-delivery-loop";

const NOW = 1_790_000_000_000;
const PROJECT = "directory:/repo";

type Source = "github" | "linear" | "atlassian" | "local_todo";

function issue(source: Source, index: number, done: boolean): FactoryDeliveryLoopIssueInput {
  return {
    id: source === "atlassian" ? `atlassian:acme.atlassian.net:${10_000 + index}` : `${source}-${index}`,
    key: source === "atlassian" ? `ACME-${index}` : `PWR-${index}`,
    title: `Work item ${index}`,
    source,
    state: done ? "done" : "todo",
    labels: [],
    updatedAt: NOW - index * 60_000,
    blockedBy: [],
    preflightStatus: "posted",
    attempts: createEmptyDeliveryLoopAttempts(),
  };
}

function snapshotWith(input: {
  issues: FactoryDeliveryLoopIssueInput[];
  atlassian: boolean;
  enabledTrackers?: FactoryTrackerKind[];
  atlassianReadFailed?: boolean;
}): FactoryDeliveryLoopSnapshot {
  const config = defaultFactoryDeliveryLoopConfig(PROJECT, { now: NOW });
  if (input.enabledTrackers) config.enabledTrackers = input.enabledTrackers;
  return {
    projectKey: PROJECT,
    linearConnected: true,
    githubConnected: true,
    availableTrackers: { local: true, github: true, linear: true, atlassian: input.atlassian },
    ...(input.atlassian ? { atlassianConnected: true } : {}),
    ...(input.atlassianReadFailed ? { atlassianReadFailed: true } : {}),
    liveExecutionAvailable: true,
    config,
    issues: input.issues,
    lastTick: {
      dryRun: true,
      evaluatedAt: NOW,
      controls: { ok: true, issuesRead: input.issues.length, errors: [] },
      actions: input.issues.map((item) => ({
        issueId: item.id,
        issueKey: item.key,
        state: item.state,
        nextState: "in_progress",
        action: "dispatch_implement",
        label: "Implement",
        dryRunLabel: "Would implement",
        reason: "Oldest ready",
        deferredByTickCap: false,
        disarmAutoMerge: false,
        nextAttempts: item.attempts,
        quotedUntrustedComments: [],
        blockedByKeys: [],
      })),
      tickBudgetUsed: { implement: 0, fix: 0, reviewer: 0, preflight: 0, notifications: 0 },
      cycleGroups: [],
    },
  };
}

const sourceArb = fc.constantFrom<Source>("github", "linear", "atlassian", "local_todo");

describe("dry-run plan with Jira intake", () => {
  it("names a Jira issue as Jira and counts it under Jira, never Linear", () => {
    // Oracle: each open issue is counted under exactly the tracker it came
    // from, and a row's source and reference name that tracker.
    fc.assert(
      fc.property(
        fc.array(fc.tuple(sourceArb, fc.boolean()), { maxLength: 12 }),
        fc.boolean(),
        (specs, atlassian) => {
          const issues = specs.map(([source, done], index) => issue(source, index, done));
          const plan = deriveFactoryDryRunPlan({
            projectKey: PROJECT,
            snapshot: snapshotWith({ issues, atlassian }),
            ownerLabel: "This Mac",
            now: NOW,
          });
          const open = issues.filter((item) => item.state !== "done");
          const openOf = (source: Source) => open.filter((item) => item.source === source).length;

          const coverage = new Map(plan.coverage.map((item) => [item.sourceId, item]));
          expect(coverage.get("linear")?.count).toBe(openOf("linear"));
          expect(coverage.get("github")?.count).toBe(openOf("github"));
          if (atlassian) expect(coverage.get("atlassian")).toMatchObject({ label: "Jira", state: "ok", count: openOf("atlassian") });
          else expect(coverage.has("atlassian")).toBe(false);

          expect(plan.rows.filter((row) => row.source === "jira")).toHaveLength(openOf("atlassian"));
          for (const row of plan.rows) {
            const item = issues.find((candidate) => candidate.id === row.key);
            if (item?.source !== "atlassian") continue;
            expect(row.source).toBe("jira");
            expect(row.ref).toBe(`Jira ${item.key}`);
          }
        },
      ),
    );
  });

  it("shows a failed Jira read and a turned-off Jira source only when Jira is configured", () => {
    const issues = [issue("atlassian", 1, false)];
    const failed = deriveFactoryDryRunPlan({
      projectKey: PROJECT,
      snapshot: snapshotWith({ issues, atlassian: true, atlassianReadFailed: true }),
      ownerLabel: "This Mac",
      now: NOW,
    });
    expect(failed.coverage.find((item) => item.sourceId === "atlassian")).toMatchObject({ state: "failed" });

    const off = deriveFactoryDryRunPlan({
      projectKey: PROJECT,
      snapshot: snapshotWith({ issues, atlassian: true, enabledTrackers: ["local", "github"] }),
      ownerLabel: "This Mac",
      now: NOW,
    });
    expect(off.coverage.find((item) => item.sourceId === "atlassian")).toMatchObject({ state: "missing" });

    const unconfigured = deriveFactoryDryRunPlan({
      projectKey: PROJECT,
      snapshot: snapshotWith({ issues: [], atlassian: false, atlassianReadFailed: true }),
      ownerLabel: "This Mac",
      now: NOW,
    });
    expect(unconfigured.coverage.map((item) => item.sourceId)).toEqual(["local", "github", "linear", "github-ci"]);
  });
});
