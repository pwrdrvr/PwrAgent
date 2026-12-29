import fc from "fast-check";
import { expect, it } from "vitest";
import {
  dreamingProjectKeys, runFactoryPortfolio, type FactoryPortfolioStore, type PortfolioEffort,
} from "@pwragent/owner-core/factory-portfolio";
import { defaultFactoryDeliveryLoopConfig, type FactoryDeliveryLoopIssueInput } from "@pwragent/shared/factory-delivery-loop";
import type { FactoryPortfolioGroup, FactoryPortfolioStatus } from "@pwragent/shared/factory-portfolio";
import { BUILTIN_PR_LATE_WORKFLOW_ID, resolveFactoryProjectAutomation } from "@pwragent/shared/factory-workflow";
import { handleFactoryPortfolio, type PortfolioPorts } from "../factory/factory-portfolio";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const scope = { name: "demo", effortId: "e" };
const context = { caller: { backend: "codex", threadId: "worker" } } as const;

function fixture(n: number, projects = n) {
  const keys = Array.from({ length: projects }, (_, i) => "directory:/fixture/" + i);
  const steps = keys.slice(0, n).map((projectKey, i) =>
    ({ projectKey, title: "step " + i, after: [] as string[] }));
  const group: FactoryPortfolioGroup = {
    name: scope.name, revision: 1, createdRevision: 1, defaults: { coordinate: true, dreaming: false },
    members: steps.map(({ projectKey }) => ({ projectKey })),
  };
  const work = new Map<string, FactoryDeliveryLoopIssueInput>();
  let effort: PortfolioEffort | undefined;
  const counts = { directories: 0, inventories: 0, policies: 0, inspections: 0, issues: 0, writes: 0 };
  const store: FactoryPortfolioStore = {
    transaction: (_, run) => run(),
    group: () => group, revision: () => group.revision, list: () => [group],
    save: () => { throw new Error("Unexpected edit"); },
    recent: () => [], effort: () => effort, record: (_, __, value) => { effort = value; },
    issue: key => { counts.issues++; return work.get(key); },
    enqueue: (key, issue) => { counts.writes++; work.set(key, issue); },
  };
  const inventory = new Map(keys.map(key => [key, {
    label: key, location: "local" as const, policy: () => ({ revision: "1", registered: true }),
  }]));
  const preview = () => runFactoryPortfolio(store, inventory, { action: "preview", ...scope, steps }, 1) as FactoryPortfolioStatus;
  const assignment = {
    workflowId: BUILTIN_PR_LATE_WORKFLOW_ID,
    automation: { ...resolveFactoryProjectAutomation(), mode: "live" as const, spendUsd: 10 },
  };
  const config = {
    projectPolicies: Object.fromEntries(keys.map(key => [key, { autopilotMode: "semi_auto" as const }])),
    workflowLibrary: { assignments: Object.fromEntries(keys.map(key => [key, assignment])), workflows: [], snippets: [] },
  };
  const ports: PortfolioPorts = {
    store: Object.assign(store, { loop: { readConfig: (key: string) => {
      counts.policies++;
      return { ...defaultFactoryDeliveryLoopConfig(key, { now: 1 }), enrolled: true, mode: "live" as const };
    } } }),
    readiness: async () => { counts.inspections++; return { revision: "local" }; },
    authorized: async () => true, owner: () => "local", config: () => config, now: () => 1,
    listProjects: async () => {
      counts.inventories++;
      return keys.map(key => {
        counts.directories++;
        return { key, label: key, path: key.slice(10), isGitRepository: true };
      });
    },
  };
  return { group, steps, preview, work, store, inventory, counts, ports };
}

it("rejects cycles, unknown prerequisites and duplicate projects before staging any briefs", () => {
  const { steps, preview, work } = fixture(2);
  steps[0]!.after = [steps[1]!.projectKey];
  steps[1]!.after = [steps[0]!.projectKey];
  expect(preview).toThrow(/cycle/);
  steps[1]!.after = ["another"];
  expect(preview).toThrow(/prerequisite/);
  steps[1]!.projectKey = steps[0]!.projectKey;
  expect(preview).toThrow(/one step/);
  expect(work.size).toBe(0);
});

it("releases only four ready members even when every project opts in", () => {
  const { preview, steps } = fixture(16);
  expect(preview().effort?.next).toEqual(steps.slice(0, 4).map(step => step.projectKey));
});

it("matches a Done-only oracle across cancellation, stale status, rollback and duplicate requests", () => {
  fc.assert(fc.property(fc.array(fc.constantFrom("done", "canceled", "requires_human", "in_progress", "duplicate", "todo"),
    { minLength: 1, maxLength: 16, size: "max" }), states => {
    const { steps, preview, work, store, inventory } = fixture(2);
    const [a, b] = steps.map(s => s.projectKey);
    steps[1]!.after = [a!];
    const first = preview().effort!;
    const start = { action: "start" as const, ...scope, steps, expectedPlanDigest: first.planDigest, projectKeys: [a!] };
    runFactoryPortfolio(store, inventory, start, 2);
    for (const state of states) {
      const before = preview().effort!;
      work.get(a!)!.state = state;
      const replay = runFactoryPortfolio(store, inventory, start, 3) as FactoryPortfolioStatus;
      expect(replay.effort?.queuedNow).toEqual([]);
      expect(replay.effort?.next).toEqual(state === "done" ? [b] : []);
      expect(work.size).toBe(1);
      if (before.next.length && state !== "done") {
        expect(() => runFactoryPortfolio(store, inventory, {
          action: "advance", ...scope, expectedPlanDigest: before.planDigest, projectKeys: [b!],
        }, 4)).toThrow(/changed/);
      }
    }
  }), { numRuns: dstRunCount(6) });
});

it("does one inventory and one scoped policy and item lookup per member, independent of unrelated projects", async () => {
  for (const projects of [16, 32, 64]) for (const n of [4, 8, 16]) {
    const { ports, counts, steps } = fixture(n, projects);
    const result = await handleFactoryPortfolio(ports, {
      operation: "read_factory_portfolio", args: { action: "preview", ...scope, steps }, context,
    });
    expect(result.ok).toBe(true);
    if (process.env.PORTFOLIO_TRACE) console.info({ n, projects, counts });
    expect(counts).toEqual({ inventories: 1, directories: projects, policies: n, inspections: n, issues: n, writes: 0 });
  }
});

it("serializes duplicate starts after reordered discovery, fencing revoked assignments and new group overrides", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), async (scheduler, edit, revoke) => {
    const clock = createSimulatedClock();
    try {
      const { ports, group, steps, counts } = fixture(2);
      ports.now = clock.now;
      const preview = await handleFactoryPortfolio(ports, {
        operation: "read_factory_portfolio", context, args: { action: "preview", steps, ...scope },
      });
      if (!preview.ok) throw new Error(preview.error.message);
      const snapshot = preview.data as unknown as FactoryPortfolioStatus;
      const launch = snapshot.effort!;
      const list = ports.listProjects.bind(ports);
      ports.listProjects = () => scheduler.schedule(list(), "registration");
      ports.readiness = key => scheduler.schedule(Promise.resolve({ revision: "local" }), key);
      let authorized = true;
      ports.authorized = async () => {
        await scheduler.schedule(Promise.resolve(), "check live role");
        return authorized;
      };
      const start = () => handleFactoryPortfolio(ports, {
        operation: "manage_factory_portfolio", context,
        args: { action: "start", ...scope, steps, projectKeys: launch.next, expectedPlanDigest: launch.planDigest },
      });
      let writesBeforeRevocation = -1;
      const update = scheduler.schedule(Promise.resolve(), "owner changes").then(() => {
        clock.jump(-5_000);
        writesBeforeRevocation = counts.writes;
        if (edit) {
          group.revision++;
          group.members[0]!.coordinate = false;
          group.members[0]!.dreaming = true;
        }
        if (revoke) authorized = false;
      });
      let settled = false;
      const results = Promise.all([start(), start(), update]).finally(() => { settled = true; });
      await drainSchedulerUntil(scheduler, () => settled);
      const [one, two] = await results;
      expect(counts.writes).toBe(edit || revoke ? writesBeforeRevocation : 2);
      expect([0, 2]).toContain(counts.writes);
      expect(one.ok || two.ok).toBe(counts.writes === 2);
      expect(dreamingProjectKeys(snapshot)).toEqual([]);
    } finally {
      clock.restore();
    }
  }), { numRuns: dstRunCount(8) });
});

it("holds unavailable policy and exhausted budget independently of another project's allowance", async () => {
  const { ports, steps } = fixture(3);
  ports.readiness = async key => {
    if (key === steps[0]!.projectKey) throw new Error("offline");
    return { revision: "policy", hold: key === steps[1]!.projectKey ? "Daily budget exhausted" : undefined };
  };
  const preview = await handleFactoryPortfolio(ports, {
    operation: "read_factory_portfolio", context, args: { action: "preview", steps, ...scope },
  });
  expect(preview).toMatchObject({ ok: true, data: { partial: true, effort: {
    next: [steps[2]!.projectKey], rows: [
      { state: "held" }, { state: "held", reason: "Daily budget exhausted" }, { state: "ready" },
    ],
  } } });
});

it("keeps issued results visible after renames or member edits and explains every non-running gate", () => {
  const { group, steps, preview, work, store, inventory } = fixture(2);
  const key = steps[0]!.projectKey;
  steps[1]!.after = [key];
  const first = preview().effort!;
  runFactoryPortfolio(store, inventory, {
    action: "start", ...scope, steps, expectedPlanDigest: first.planDigest, projectKeys: [key],
  }, 2);
  const issue = work.get(key)!;
  const states = {
    backlog: "held", todo: "queued", in_progress: "running", pending_ci: "waiting",
    applying_feedback: "running", ready_for_owner_review: "needs_input", external_review_required: "waiting",
    approved: "waiting", input_required: "needs_input", deferred: "held", waiting_on_subtasks: "waiting",
    requires_human: "needs_input", done: "done", canceled: "canceled", duplicate: "canceled",
  } as const satisfies Record<FactoryDeliveryLoopIssueInput["state"], string>;
  const rows = () => (runFactoryPortfolio(store, inventory, {
    action: "status", ...scope,
  }, 3) as FactoryPortfolioStatus).effort!.rows;
  for (const state of Object.keys(states) as (keyof typeof states)[]) {
    issue.state = state;
    const [row, dependent] = rows();
    expect(row?.state).toBe(states[state]);
    if (!["running", "done"].includes(states[state])) expect(row?.reason).toBeTruthy();
    if (state === "canceled") expect(dependent?.reason).toContain("new effort");
  }
  issue.title = "Renamed by owner";
  issue.state = "done";
  group.members.shift();
  expect(rows().map(row => row.state)).toEqual(["done", "ready"]);
});

it("unrelated progress cannot invalidate a confirmed release for an independent project", () => {
  const { steps, preview, work, store, inventory } = fixture(3);
  const [a, b, c] = steps.map(s => s.projectKey);
  steps[2]!.after = [a!];
  const start = preview().effort!;
  runFactoryPortfolio(store, inventory, {
    action: "start", ...scope, steps, expectedPlanDigest: start.planDigest, projectKeys: start.next,
  }, 2);
  work.get(a!)!.state = "done";
  const release = preview().effort!;
  work.get(b!)!.state = "pending_ci";
  runFactoryPortfolio(store, inventory, {
    action: "advance", ...scope, expectedPlanDigest: release.planDigest, projectKeys: [c!],
  }, 3);
  expect(work.has(c!)).toBe(true);
});

it("a lost directory read makes all members unavailable and cannot release the previously ready wave", async () => {
  const { ports, steps, work } = fixture(2);
  const args = { action: "preview" as const, ...scope, steps };
  const read = () => handleFactoryPortfolio(ports, { operation: "read_factory_portfolio", args, context });
  const preview = await read();
  if (!preview.ok) throw new Error(preview.error.message);
  const { planDigest, next } = (preview.data as unknown as FactoryPortfolioStatus).effort!;
  ports.listProjects = async () => { throw new Error("owner unavailable"); };
  expect(await read()).toMatchObject({ ok: true, data: { partial: true, effort: { next: [] } } });
  expect(await handleFactoryPortfolio(ports, {
    operation: "manage_factory_portfolio", context,
    args: { ...args, action: "start", projectKeys: next, expectedPlanDigest: planDigest },
  })).toMatchObject({ ok: false });
  expect(work.size).toBe(0);
});
