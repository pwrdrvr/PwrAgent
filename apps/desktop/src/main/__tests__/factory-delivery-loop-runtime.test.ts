import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";
import {
  computeDeliveryLoopContentFingerprint,
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
} from "@pwragent/shared/factory-delivery-loop";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { checkedPeerInventory } from "../factory/factory-setup-inventory";
import type { FactoryPeerLocalItemsResponse } from "@pwragent/shared/factory-workflow";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";

function createMemoryStore(): FactoryDeliveryLoopStore {
  const configs = new Map<string, FactoryDeliveryLoopConfig>();
  const issues = new Map<string, FactoryDeliveryLoopIssueInput[]>();
  return {
    readConfig: (projectKey) => configs.get(projectKey),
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
    listIssues: (projectKey) => issues.get(projectKey) ?? [],
    saveIssuesBatch: (projectKey, next) => {
      const existing = issues.get(projectKey) ?? [];
      const byId = new Map(existing.map((item) => [item.id, item]));
      for (const item of next) {
        byId.set(item.id, item);
      }
      issues.set(projectKey, [...byId.values()]);
      return next.length;
    },
  };
}

describe("factory-delivery-loop-runtime", () => {
  it("reports the first dispatch check that fails", async () => {
    const checkOrder = ["paused", "owner", "sync", "refinery", "harness", "ready", "capacity"] as const;
    const projectKey = "directory:/example/aster";
    const item: FactoryDeliveryLoopIssueInput = {
      id: "local-first", key: "LOCAL-FIRST", source: "local_brief", title: "Document startup",
      state: "todo", labels: [], updatedAt: 1, blockedBy: [],
      preflightStatus: "skipped", attempts: createEmptyDeliveryLoopAttempts(),
    };
    const check = async (checksPass: readonly boolean[]) => {
      const [live, owner, synced, refinery, harness, ready, capacity] = checksPass;
      const store = createMemoryStore();
      const config = defaultFactoryDeliveryLoopConfig(projectKey, { now: 1 });
      store.saveConfig({
        ...config, enrolled: true, mode: live ? "live" : "dry_run",
        caps: { ...config.caps, stageWip: { implement: 1, fix: 1, review: 1, preflight: 1, reservedReviewSlots: 0 } },
      });
      const issues = [
        ...(ready ? [item] : []),
        ...(!capacity ? [{
          ...item, id: "working", key: "LOCAL-WORKING", state: "in_progress" as const,
          liveTask: { taskId: "current", status: "running" as const, role: "builder" as const, category: "implement" as const, startedAt: 1, lastUpdatedAt: 1 },
        }] : []),
      ];
      store.saveIssuesBatch(projectKey, issues);
      const runtime = createFactoryDeliveryLoopRuntime({
        store, leaseHeld: () => Boolean(owner), now: () => 2,
        ports: harness ? { dispatchTask: async () => ({ placed: true, taskId: "first-thread" }) } : undefined,
        syncProjectIssues: async () => ({ issues, warnings: synced ? [] : ["Tracker read timed out"] }),
        evaluateRefineryAuthority: async () => ({
          repositoryKey: projectKey, authorized: Boolean(refinery), role: refinery ? "primary" : "standby",
          reason: refinery ? "standalone_local" : "pinned_remote", mode: "auto", epoch: 0, detail: "Refinery status",
        }),
      });
      const firstFailure = checkOrder[checksPass.indexOf(false)];
      const result = await runtime.evaluateTick({ projectKey });
      expect(result.tick.blockedBy?.check).toBe(firstFailure);
      if (firstFailure === "capacity") expect(result.tick.blockedBy?.fix).toBe("review_capacity");
      expect(result.snapshot.lastTick?.blockedBy).toEqual(result.tick.blockedBy);
      if (firstFailure) expect(result.tick.dispatchedIssueIds ?? []).toEqual([]);
      else expect(result.tick.dispatchedIssueIds).toContain(item.id);
    };

    for (let firstFailure = 0; firstFailure <= checkOrder.length; firstFailure += 1) {
      await check(checkOrder.map((_, index) => index !== firstFailure));
    }
    await fc.assert(fc.asyncProperty(fc.tuple(
      fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(),
    ), check), { numRuns: 5 });
  });

  it("keeps an operator-created Local item ready through preview and pause, then starts it on Live", async () => {
    const projectKey = "directory:/example/aster";
    const store = createMemoryStore();
    const dispatch = vi.fn(async () => ({ placed: true as const, taskId: "first-thread" }));
    const runtime = createFactoryDeliveryLoopRuntime({ store, leaseHeld: () => true, ports: { dispatchTask: dispatch } });
    const added = await runtime.command({
      action: "upsert_local_item", projectKey,
      item: { id: "local-first", title: "Document startup", source: "local_brief", state: "todo" },
    });
    expect(added.issues[0]).toMatchObject({ id: "local-first", source: "local_brief", state: "todo" });
    expect(added.issues[0]?.sourceThreadUrl).toBeUndefined();
    expect(added.lastTick?.actions ?? []).toContainEqual(expect.objectContaining({ action: "dispatch_implement" }));
    await runtime.command({ action: "enroll", projectKey });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    await runtime.command({ action: "set_mode", projectKey, mode: "dry_run" });
    const paused = await runtime.evaluateTick({ projectKey, dryRunOverride: false });
    expect(paused.tick.blockedBy?.check).toBe("paused");
    expect(dispatch).not.toHaveBeenCalled();
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    const live = await runtime.evaluateTick({ projectKey });
    expect(live.tick.dispatchedIssueIds).toEqual(["local-first"]);
    expect(live.snapshot.issues[0]?.liveTask?.taskId).toBe("first-thread");
  });

  it("leaves the Local item Ready and reports a harness refusal to snapshot readers", async () => {
    const projectKey = "directory:/example/aster";
    const store = createMemoryStore();
    const runtime = createFactoryDeliveryLoopRuntime({
      store, leaseHeld: () => true,
      ports: { dispatchTask: async () => { throw new Error("Codex is unavailable"); } },
    });
    await runtime.command({
      action: "upsert_local_item", projectKey,
      item: { id: "local-first", title: "Document startup", state: "todo" },
    });
    await runtime.command({ action: "enroll", projectKey });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    await expect(runtime.evaluateTick({ projectKey })).rejects.toThrow("Codex is unavailable");
    const snapshot = await runtime.command({ action: "snapshot", projectKey, cached: true });
    expect(snapshot.lastTick?.blockedBy).toEqual({
      check: "harness", detail: "Codex is unavailable", fix: "configure_harness",
    });
    expect(snapshot.issues[0]).toMatchObject({ id: "local-first", state: "todo" });
  });

  it("keeps freshly hydrated tracker work visible in a blocked live snapshot", async () => {
    const projectKey = "directory:/example/aster";
    const store = createMemoryStore();
    const ready: FactoryDeliveryLoopIssueInput = {
      id: "fresh-item", key: "AST-42", title: "Fresh tracker item", state: "todo",
      source: "github", labels: [], updatedAt: 1, blockedBy: [],
      preflightStatus: "skipped", attempts: createEmptyDeliveryLoopAttempts(),
    };
    const runtime = createFactoryDeliveryLoopRuntime({
      store, leaseHeld: () => true,
      ports: { dispatchTask: async () => ({ placed: true, taskId: "unexpected-thread" }) },
      syncProjectIssues: async () => ({ issues: [ready] }),
      evaluateRefineryAuthority: async () => ({
        repositoryKey: projectKey, authorized: false, role: "standby",
        reason: "pinned_remote", mode: "pinned", epoch: 1, detail: "Refinery is on another host",
      }),
    });
    await runtime.command({ action: "enroll", projectKey });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    expect((await runtime.command({ action: "snapshot", projectKey, refresh: true })).issues).toEqual([ready]);
    const tick = await runtime.evaluateTick({ projectKey });
    expect(tick.tick.blockedBy?.check).toBe("refinery");
    expect(store.listIssues(projectKey)).toEqual([]);
    const cached = await runtime.command({ action: "snapshot", projectKey, cached: true });
    expect(cached.issues).toEqual([ready]);
    expect(cached.lastTick?.blockedBy?.check).toBe("refinery");
  });

  it("reports an unmet dependency before claiming that more capacity can start work", async () => {
    const projectKey = "directory:/example/aster";
    const store = createMemoryStore();
    const dispatchTask = vi.fn(async () => ({ placed: true as const, taskId: "unexpected-thread" }));
    const runtime = createFactoryDeliveryLoopRuntime({ store, leaseHeld: () => true, ports: { dispatchTask } });
    await runtime.command({
      action: "upsert_local_item", projectKey,
      item: {
        id: "waiting", title: "Later", state: "todo",
        blockedBy: [{ id: "prerequisite", key: "LOCAL-DEP", state: "backlog" }],
      },
    });
    await runtime.command({ action: "enroll", projectKey });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    const result = await runtime.evaluateTick({ projectKey });
    expect(result.tick.blockedBy).toMatchObject({
      check: "ready", detail: expect.stringContaining("LOCAL-DEP"), fix: "add_work",
    });
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("does not dispatch tracker work already owned outside Factory", async () => {
    await fc.assert(fc.asyncProperty(
      fc.constantFrom("title", "branch", "attached", "pull_request", "tracker"),
      fc.constantFrom("todo", "in_progress"),
      async (match, state) => {
        const projectKey = "directory:/example/aster";
        const issue: FactoryDeliveryLoopIssueInput = {
          id: "tracker-issue",
          key: "AST-237",
          title: "Deliver the change",
          source: "linear",
          state: match === "tracker" ? "in_progress" : state,
          labels: [],
          updatedAt: 1,
          blockedBy: [],
          preflightStatus: "posted",
          attempts: createEmptyDeliveryLoopAttempts(),
        };
        const readRepoThreads = async () => match === "tracker" ? [] : [{
          threadRef: "pwragent://thread/coordinator?backend=codex",
          title: match === "title" ? "Coordinate AST-237" : "Coordinate work",
          hostLabel: "Local",
          status: "active" as const,
          branches: match === "branch" ? ["feature/ast-237-webhook"] : [],
          issueReferences: match === "attached" ? ["https://linear.app/aster/issue/AST-237"] : [],
          pullRequests: match === "pull_request" ? [{ number: 8, title: "Finish AST-237", headBranch: "feature/webhook" }] : [],
        }];
        const dispatchTask = vi.fn(async () => undefined);
        const runtime = createFactoryDeliveryLoopRuntime({
          store: createMemoryStore(),
          leaseHeld: () => true,
          ports: { dispatchTask },
          ...{ readRepoThreads },
        });
        await runtime.command({ action: "enroll", projectKey });
        await runtime.command({ action: "set_mode", projectKey, mode: "live" });
        const dry = await runtime.evaluateTick({ projectKey, issues: [issue], dryRunOverride: true });
        const live = await runtime.evaluateTick({ projectKey, issues: [issue] });
        expect([dry.tick.actions[0]?.action, live.tick.actions[0]?.action]).toEqual(["hold", "hold"]);
        expect(dispatchTask).not.toHaveBeenCalled();
      },
    ), { numRuns: 10, examples: [["title", "todo"], ["branch", "todo"], ["attached", "todo"], ["pull_request", "todo"], ["tracker", "in_progress"]] });
  });

  it("refreshes the tracker and open PRs before acting on a stale manual dispatch", async () => {
    const projectKey = "directory:/example/aster";
    const makeIssue = (id: number, state: FactoryDeliveryLoopIssueInput["state"]): FactoryDeliveryLoopIssueInput => ({
      id: String(id), key: `AST-${id}`, title: "Pending delivery", source: "linear", state,
      labels: [], updatedAt: 1, blockedBy: [], preflightStatus: "posted", attempts: createEmptyDeliveryLoopAttempts(),
    });
    const dispatchTask = vi.fn(async () => undefined);
    const runtime = createFactoryDeliveryLoopRuntime({
      store: createMemoryStore(), leaseHeld: () => true, readRepoThreads: async () => [],
      ports: { dispatchTask },
      syncProjectIssues: async () => ({
        issues: [makeIssue(1, "in_progress"), makeIssue(2, "todo"), makeIssue(3, "todo")],
        openPullRequests: [{ number: 42, title: "AST-2 delivery" }, { number: 43, headBranch: "feature/ast-2" }],
      }),
    });
    await runtime.command({ action: "enroll", projectKey });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    const snapshot = await runtime.command({
      action: "evaluate_tick", projectKey, issues: [makeIssue(1, "todo"), makeIssue(2, "todo")],
    });
    expect(snapshot.lastTick?.actions.map(({ issueKey, dispatchHold }) => [issueKey, dispatchHold?.kind]))
      .toEqual([["AST-1", "tracker_in_progress"], ["AST-2", "open_pr"]]);
    expect(dispatchTask).not.toHaveBeenCalled();
  });

  it("keeps the recorded Jira status on issues an evaluate_tick command supplies", async () => {
    // The command parser rebuilds each supplied issue field by field; a
    // dropped jiraStatusName would make the next sync miss a person's move.
    // (This project has no Jira scope, so the row is not an Atlassian one.)
    const projectKey = "directory:/example/acme";
    const runtime = createFactoryDeliveryLoopRuntime({
      store: createMemoryStore(), leaseHeld: () => true, readRepoThreads: async () => [], ports: {},
    });
    await runtime.command({ action: "enroll", projectKey });
    const snapshot = await runtime.command({
      action: "evaluate_tick",
      projectKey,
      issues: [{
        id: "acme-12", key: "ACME-12", title: "Work", state: "deferred", jiraStatusName: "Backlog",
        labels: [], updatedAt: 1, blockedBy: [], preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      }],
    });
    expect(snapshot.issues.find((issue) => issue.key === "ACME-12")?.jiraStatusName).toBe("Backlog");
  });

  it("serializes adoption with a scheduled or manual tick while reading the tracker", async () => {
    await fc.assert(fc.asyncProperty(fc.scheduler(), async (scheduler) => {
      const projectKey = "directory:/example/aster";
      const threadRef = "pwragent://thread/coordinator?backend=codex";
      const store = createMemoryStore();
      const issue: FactoryDeliveryLoopIssueInput = {
        id: "1", key: "AST-1", title: "Work", state: "in_progress", labels: [], updatedAt: 1,
        blockedBy: [], preflightStatus: "posted", attempts: createEmptyDeliveryLoopAttempts(),
      };
      store.saveIssuesBatch(projectKey, [issue]);
      const dispatchTask = vi.fn(async () => undefined);
      const runtime = createFactoryDeliveryLoopRuntime({
        store, leaseHeld: () => true, ports: { dispatchTask },
        syncProjectIssues: () => scheduler.schedule(Promise.resolve({ issues: store.listIssues(projectKey) })),
        readRepoThreads: () => scheduler.schedule(Promise.resolve([{
          threadRef, title: "AST-1 coordinator", hostLabel: "Local", status: "active" as const,
          branches: [], issueReferences: [], pullRequests: [],
        }])),
      });
      const adopting = runtime.command({ action: "adopt_thread", projectKey, threadRef, issueKeys: ["AST-1"] });
      let settled = false;
      const completing = Promise.all([adopting, expect(runtime.evaluateTick({ projectKey })).rejects.toThrow("already running")])
        .finally(() => { settled = true; });
      void completing.catch(() => undefined);
      await drainSchedulerUntil(scheduler, () => settled);
      await completing;
      expect(store.listIssues(projectKey)[0]).toMatchObject({ adoptedThread: true, owningThreadId: threadRef });
      expect(dispatchTask).not.toHaveBeenCalled();
    }), { numRuns: 5 });
  });

  it("adopts the coordinator without touching its active turn or creating a new workspace", async () => {
    const projectKey = "directory:/example/aster";
    const threadRef = "pwragent://thread/coordinator?backend=codex";
    const issue: FactoryDeliveryLoopIssueInput = {
      id: "tracker-issue", key: "AST-237", title: "Deliver the change",
      source: "linear", state: "in_progress", labels: [], updatedAt: 1,
      blockedBy: [], preflightStatus: "posted", attempts: createEmptyDeliveryLoopAttempts(),
    };
    const store = createMemoryStore();
    store.saveIssuesBatch(projectKey, [issue]);
    const dispatchTask = vi.fn(async () => undefined);
    const cancelTask = vi.fn(async () => undefined);
    const readRepoThreads = async () => [{
      threadRef, title: "Coordinate AST-237", hostLabel: "Local",
      status: "active" as const, worktreePath: "/example/worktree",
      branches: [], issueReferences: [], pullRequests: [],
    }];
    const runtime = createFactoryDeliveryLoopRuntime({
      store, leaseHeld: () => true,
      ports: { dispatchTask, cancelTask },
      ...{ readRepoThreads },
    });
    await runtime.command({ action: "enroll", projectKey });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    await runtime.command({ action: "adopt_thread", projectKey, threadRef, issueKeys: ["AST-237"] });
    expect(store.listIssues(projectKey)[0]).toMatchObject({
      owningThreadId: threadRef, owningWorktreePath: "/example/worktree",
    });
    const tick = await runtime.evaluateTick({ projectKey });
    expect(tick.snapshot.config.mode).toBe("live");
    expect(tick.tick.actions[0]?.action).toBe("hold");
    expect(dispatchTask).not.toHaveBeenCalled();
    expect(cancelTask).not.toHaveBeenCalled();
  });

  it("returns the saved pool size with a separate warning when the checkout could not be drained", async () => {
    const projectKey = "directory:/example/aster";
    const store = createMemoryStore();
    const pool = { slots: [{ path: "/repo/slot", state: "dirty_quarantined" as const }] };
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      worktreePool: { summary: () => pool, inspect: async () => pool, trim: async () => { throw new Error("Checkout is locked."); } },
    });
    await expect(runtime.command({ action: "set_worktree_pool_size", projectKey, worktreePoolSize: 0 })).resolves.toMatchObject({
      config: { worktreePoolSize: 0 },
      worktreePool: { ...pool, cleanupWarning: "Checkout is locked." },
    });
    expect(store.readConfig(projectKey)?.worktreePoolSize).toBe(0);
  });

  it("includes current worktree pool state in preview and reclaim responses", async () => {
    const projectKey = "directory:/example/aster";
    const pool = { slots: [{ path: "/repo/slot", state: "idle" as const }] };
    const runtime = createFactoryDeliveryLoopRuntime({
      store: createMemoryStore(),
      leaseHeld: () => true,
      worktreePool: { summary: () => pool, inspect: async () => pool, trim: async () => {} },
    });
    for (const action of ["snapshot", "evaluate_tick", "reclaim_leases"]) {
      await expect(runtime.command({ action, projectKey, dryRun: true })).resolves.toMatchObject({ worktreePool: pool });
    }
  });

  it("gates live mode until live ports are wired, enrolls strictly in dry_run first, and resets re-enroll to dry_run", async () => {
    const store = createMemoryStore();
    let clock = 1_790_000_000_000;
    const projectKey = "directory:/example/aster";

    // Without live ports: snapshot reports liveExecutionAvailable=false and rejects live mode.
    const dryOnlyRuntime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      readLinearTeamKey: async () => "AST",
      now: () => ++clock,
    });
    const dryOnlySnap = await dryOnlyRuntime.command({ action: "snapshot", projectKey });
    expect(dryOnlySnap.liveExecutionAvailable).toBe(false);
    await dryOnlyRuntime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
    await expect(dryOnlyRuntime.command({ action: "set_mode", projectKey, mode: "live" }))
      .rejects.toThrow("not yet wired");

    // With wired live ports: enrolls in dry_run, blocks live before enroll, allows live after enroll.
    const wiredStore = createMemoryStore();
    const runtime = createFactoryDeliveryLoopRuntime({
      store: wiredStore,
      leaseHeld: () => true,
      readLinearTeamKey: async () => "AST",
      ports: { dispatchTask: async () => undefined },
      now: () => ++clock,
    });

    const initial = await runtime.command({ action: "snapshot", projectKey });
    expect(initial.linearConnected).toBe(true);
    expect(initial.liveExecutionAvailable).toBe(true);
    expect(initial.config.enrolled).toBe(false);
    expect(initial.config.mode).toBe("dry_run");

    await expect(runtime.command({ action: "set_mode", projectKey, mode: "live" }))
      .rejects.toThrow("Enroll the project in dry run");

    const enrolled = await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
    expect(enrolled.config.enrolled).toBe(true);
    expect(enrolled.config.mode).toBe("dry_run");

    const live = await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    expect(live.config.mode).toBe("live");

    // Disabling and re-enrolling must return to dry_run first.
    await runtime.command({ action: "set_enrolled", projectKey, enrolled: false });
    const reEnrolled = await runtime.command({ action: "set_enrolled", projectKey, enrolled: true });
    expect(reEnrolled.config.enrolled).toBe(true);
    expect(reEnrolled.config.mode).toBe("dry_run");
  });

  it("calls disarmAutoMerge strictly BEFORE dispatchTask in live mode and calls zero ports in dry_run", async () => {
    const store = createMemoryStore();
    const callOrder: string[] = [];
    const disarmAutoMerge = vi.fn(async () => { callOrder.push("disarm"); });
    const dispatchTask = vi.fn(async () => { callOrder.push("dispatch"); });
    const transitionIssueState = vi.fn(async () => { callOrder.push("transition"); });
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      ports: { disarmAutoMerge, dispatchTask, transitionIssueState },
      now: () => 1_790_000_000_000,
    });
    const projectKey = "directory:/example/aster";
    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });

    const headOid = "7c1e2b0" + "a".repeat(33);
    const issue: FactoryDeliveryLoopIssueInput = {
      id: "iss-228",
      key: "AST-228",
      title: "Retry webhook deliveries",
      state: "approved",
      labels: [],
      branchName: "factory/ast-228",
      updatedAt: 1_790_000_000_000,
      blockedBy: [],
      preflightStatus: "posted",
      agentReviewedHeadOid: headOid,
      agentReviewVerdict: "approve",
      pr: {
        number: 428,
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/428",
        title: "Retry webhook deliveries",
        state: "open",
        headBranch: "factory/ast-228",
        headOid,
        mergeableState: "dirty",
        autoMergeArmed: true,
        checks: [{ name: "unit", status: "completed", conclusion: "success", isRequired: true }],
        reviews: [],
        reviewThreads: [],
      },
      attempts: createEmptyDeliveryLoopAttempts(),
    };
    store.saveIssuesBatch(projectKey, [issue]);

    // Dry run calls zero live ports.
    const dryRes = await runtime.evaluateTick({ projectKey });
    expect(dryRes.tick.dryRun).toBe(true);
    expect(dryRes.tick.actions[0]?.disarmAutoMerge).toBe(true);
    expect(disarmAutoMerge).not.toHaveBeenCalled();
    expect(dispatchTask).not.toHaveBeenCalled();

    // Switch to live and run tick: disarm must precede dispatch, and liveTask fence persists.
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    const liveRes = await runtime.evaluateTick({ projectKey });
    expect(liveRes.tick.dryRun).toBe(false);
    expect(callOrder).toEqual(["disarm", "dispatch"]);
    expect(liveRes.snapshot.issues[0]?.pr?.autoMergeArmed).toBe(false);
    expect(liveRes.snapshot.issues[0]?.autoMergeDisarmed?.prNumber).toBe(428);
    expect(liveRes.snapshot.issues[0]?.liveTask).toMatchObject({
      role: "fixer",
      category: "merge_queue_fix",
      status: "running",
    });

    // Immediate follow-up live tick hits the persisted liveTask fence and dispatches nothing.
    const followUp = await runtime.evaluateTick({ projectKey });
    expect(followUp.tick.actions[0]?.action).toBe("wait");
    expect(followUp.tick.actions[0]?.reason).toContain("Live task fence");
    expect(dispatchTask).toHaveBeenCalledTimes(1);
  });

  it("executes disarmAutoMerge before persisting state, guards notification cap, validates evaluate_tick issues, and checks lease before caching", async () => {
    const store = createMemoryStore();
    let held = true;
    let disarmShouldFail = true;
    const disarmAutoMerge = vi.fn(async () => {
      if (disarmShouldFail) throw new Error("GitHub 502 while disarming auto-merge");
    });
    const dispatchTask = vi.fn(async () => ({ taskId: "task-live-1", hostLabel: "mac-mini" }));
    const postEscalationComment = vi.fn(async () => undefined);
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => held,
      ports: { disarmAutoMerge, dispatchTask, postEscalationComment },
      now: () => 1_790_000_000_000,
    });
    const projectKey = "directory:/example/aster";
    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });

    const headOid = "7c1e2b0" + "a".repeat(33);
    const armedIssue: FactoryDeliveryLoopIssueInput = {
      id: "iss-228",
      key: "AST-228",
      title: "Retry webhook deliveries",
      state: "approved",
      labels: [],
      updatedAt: 1_790_000_000_000,
      blockedBy: [],
      preflightStatus: "posted",
      agentReviewedHeadOid: headOid,
      agentReviewVerdict: "approve",
      pr: {
        number: 428,
        url: "https://github.com/northwind-labs/Aster-Factory-Fixture/pull/428",
        title: "Retry webhook deliveries",
        state: "open",
        headBranch: "factory/ast-228",
        headOid,
        mergeableState: "dirty",
        autoMergeArmed: true,
        checks: [{ name: "unit", status: "completed", conclusion: "success", isRequired: true }],
        reviews: [],
        reviewThreads: [],
      },
      attempts: createEmptyDeliveryLoopAttempts(),
    };
    store.saveIssuesBatch(projectKey, [armedIssue]);

    // When disarmAutoMerge throws: dispatchTask is NOT called and SQLite still has autoMergeArmed=true.
    await expect(runtime.evaluateTick({ projectKey })).rejects.toThrow("GitHub 502");
    expect(dispatchTask).not.toHaveBeenCalled();
    expect(store.listIssues(projectKey)[0]?.pr?.autoMergeArmed).toBe(true);
    expect(store.listIssues(projectKey)[0]?.liveTask).toBeUndefined();

    // A live tick without the owner lease reports the blocker and stops before any mutation.
    disarmShouldFail = false;
    held = false;
    const noLease = await runtime.evaluateTick({ projectKey });
    expect(noLease.tick.blockedBy?.check).toBe("owner");
    expect(dispatchTask).not.toHaveBeenCalled();

    // Malformed evaluate_tick issues payload is rejected at IPC boundary.
    held = true;
    await expect(runtime.command({
      action: "evaluate_tick",
      projectKey,
      issues: [{ id: "bad-only" }],
    })).rejects.toThrow("Invalid Factory delivery loop");
    await expect(runtime.command({
      action: "evaluate_tick",
      projectKey,
      issues: "not-an-array",
    })).rejects.toThrow("must be an array");

    // perTick.notifications cap limits postEscalationComment calls.
    await runtime.command({ action: "update_caps", projectKey, caps: { perTick: { notifications: 1 } } });
    const escalations: FactoryDeliveryLoopIssueInput[] = [1, 2].map((idx) => ({
      id: `esc-${idx}`,
      key: `AST-${500 + idx}`,
      title: `Escalated ${idx}`,
      state: "todo",
      labels: [],
      updatedAt: 1_790_000_000_000,
      blockedBy: [],
      preflightStatus: "posted",
      attempts: { ...createEmptyDeliveryLoopAttempts(), infra: 5 },
    }));
    store.saveIssuesBatch(projectKey, escalations);
    const escRes = await runtime.evaluateTick({ projectKey });
    expect(escRes.tick.tickBudgetUsed.notifications).toBe(1);
    expect(postEscalationComment).toHaveBeenCalledTimes(1);
  });

  it("validates caps, ownerLogins, and active owner lease boundaries", async () => {
    const store = createMemoryStore();
    let held = false;
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => held,
      now: () => 1_790_000_000_000,
    });
    const projectKey = "directory:/example/aster";

    // Snapshot works without lease; mutations fail without lease.
    await expect(runtime.command({ action: "snapshot", projectKey })).resolves.toMatchObject({ projectKey });
    await expect(runtime.command({ action: "enroll", projectKey })).rejects.toThrow("owner profile lease");

    held = true;
    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });

    // Invalid caps rejected.
    await expect(runtime.command({ action: "update_caps", projectKey, caps: { ciFix: 0 } }))
      .rejects.toThrow("integer between");
    await expect(runtime.command({ action: "update_caps", projectKey, caps: { implement: 999 } }))
      .rejects.toThrow("integer between");

    // Valid cap update succeeds.
    const updated = await runtime.command({
      action: "update_caps",
      projectKey,
      caps: { ciFix: 4, infraFailures: 6 },
    });
    expect(updated.config.caps.ciFix).toBe(4);
    expect(updated.config.caps.infraFailures).toBe(6);

    // Owner logins deduplicate case-insensitively and reject invalid handles.
    await expect(runtime.command({ action: "add_owner_login", projectKey, login: "bad login!" }))
      .rejects.toThrow("GitHub login");
    const added = await runtime.command({ action: "add_owner_login", projectKey, login: "@rivera-ops" });
    expect(added.config.ownerLogins).toEqual(["rivera-ops"]);
    const dedup = await runtime.command({ action: "add_owner_login", projectKey, login: "RIVERA-OPS" });
    expect(dedup.config.ownerLogins).toEqual(["rivera-ops"]);
    const removed = await runtime.command({ action: "remove_owner_login", projectKey, login: "rivera-ops" });
    expect(removed.config.ownerLogins).toEqual([]);
  });

  it("interrupts active tasks mid-run on terminal/backlog/requires_human/stuck transitions and cleans up terminal worktrees idempotently", async () => {
    const store = createMemoryStore();
    let clock = 1_790_000_000_000;
    const interruptCalls: Array<{ issueKey: string; taskId: string; cleanupWorktree: boolean }> = [];
    const cleanupCalls: Array<{ issueKey: string; threadId: string }> = [];
    let failInterrupt = false;

    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      ports: {
        interruptTask: async (input) => {
          if (failInterrupt) throw new Error("Provider interrupt failed");
          interruptCalls.push({
            issueKey: input.issueKey,
            taskId: input.taskId,
            cleanupWorktree: input.cleanupWorktree,
          });
        },
        cleanupWorktree: async (input) => {
          cleanupCalls.push({ issueKey: input.issueKey, threadId: input.threadId });
        },
        dispatchTask: async ({ issue }) => ({
          taskId: `thread-${issue.id}`,
          owningThreadId: `thread-${issue.id}`,
          owningWorktreePath: `/tmp/wt/${issue.id}`,
        }),
        transitionIssueState: async () => undefined,
      },
      now: () => clock,
    });

    const projectKey = "directory:/example/local-only";
    await runtime.command({ action: "enroll", projectKey });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });

    // Seed two active running items: one moved to Canceled (terminal -> interrupt + cleanup),
    // one moved to Backlog (paused -> interrupt only, worktree preserved).
    const canceledRunning: FactoryDeliveryLoopIssueInput = {
      id: "loc-1",
      key: "LOCAL-1",
      title: "Canceled mid-run",
      source: "local_brief",
      state: "canceled",
      labels: [],
      updatedAt: clock,
      blockedBy: [],
      preflightStatus: "skipped",
      owningThreadId: "thread-loc-1",
      owningWorktreePath: "/tmp/wt/loc-1",
      liveTask: {
        taskId: "thread-loc-1",
        role: "builder",
        category: "implement",
        startedAt: clock - 60_000,
        lastUpdatedAt: clock - 10_000,
        status: "running",
      },
      attempts: createEmptyDeliveryLoopAttempts(),
    };
    const backlogRunning: FactoryDeliveryLoopIssueInput = {
      id: "loc-2",
      key: "LOCAL-2",
      title: "Moved back to Backlog mid-run",
      source: "local_brief",
      state: "backlog",
      labels: [],
      updatedAt: clock,
      blockedBy: [],
      preflightStatus: "skipped",
      owningThreadId: "thread-loc-2",
      owningWorktreePath: "/tmp/wt/loc-2",
      liveTask: {
        taskId: "thread-loc-2",
        role: "builder",
        category: "implement",
        startedAt: clock - 60_000,
        lastUpdatedAt: clock - 10_000,
        status: "running",
      },
      attempts: createEmptyDeliveryLoopAttempts(),
    };
    store.saveIssuesBatch(projectKey, [canceledRunning, backlogRunning]);

    // Dry run never interrupts or cleans up.
    const dryRes = await runtime.evaluateTick({ projectKey, dryRunOverride: true });
    expect(dryRes.tick.actions.map((a) => a.action)).toEqual(["cancel_task", "cancel_task"]);
    expect(interruptCalls).toHaveLength(0);
    expect(cleanupCalls).toHaveLength(0);

    // Failed interrupt does not clear liveTask in SQLite.
    failInterrupt = true;
    await expect(runtime.evaluateTick({ projectKey })).rejects.toThrow("Provider interrupt failed");
    expect(store.listIssues(projectKey).find((i) => i.id === "loc-1")?.liveTask?.status).toBe("running");

    // Live tick interrupts both, cleans up ONLY the terminal worktree, and preserves Backlog worktree.
    failInterrupt = false;
    clock += 1000;
    const liveRes = await runtime.evaluateTick({ projectKey });
    expect(interruptCalls).toEqual([
      { issueKey: "LOCAL-1", taskId: "thread-loc-1", cleanupWorktree: true },
      { issueKey: "LOCAL-2", taskId: "thread-loc-2", cleanupWorktree: false },
    ]);
    expect(cleanupCalls).toEqual([{ issueKey: "LOCAL-1", threadId: "thread-loc-1" }]);

    const after1 = liveRes.snapshot.issues.find((i) => i.id === "loc-1")!;
    const after2 = liveRes.snapshot.issues.find((i) => i.id === "loc-2")!;
    expect(after1.liveTask).toBeUndefined();
    expect(after1.owningThreadId).toBeUndefined();
    expect(after1.worktreeCleanedUpAt).toBe(clock);
    expect(after2.liveTask).toBeUndefined();
    expect(after2.owningThreadId).toBe("thread-loc-2");
    expect(after2.worktreeCleanedUpAt).toBeUndefined();

    // Subsequent tick is completely idempotent (0 interrupts, 0 cleanups).
    clock += 1000;
    await runtime.evaluateTick({ projectKey });
    expect(interruptCalls).toHaveLength(2);
    expect(cleanupCalls).toHaveLength(1);
  });

  it("enrolls, dispatches, reuses owning thread/worktree across fix cycles, and lands local work items with zero Linear connection", async () => {
    const store = createMemoryStore();
    let clock = 1_790_000_000_000;
    const dispatchLog: Array<{ action: string; reuseOwningThreadId?: string; owningThreadId?: string }> = [];
    const cleanupLog: string[] = [];

    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      ports: {
        dispatchTask: async ({ action, issue }) => {
          dispatchLog.push({
            action: action.action,
            reuseOwningThreadId: action.reuseOwningThreadId,
            owningThreadId: issue.owningThreadId,
          });
          if (action.action === "dispatch_review") {
            return { taskId: `reviewer-${clock}` };
          }
          const threadId = action.reuseOwningThreadId ?? issue.owningThreadId ?? "thread-local-wt-1";
          return {
            taskId: threadId,
            owningThreadId: threadId,
            owningWorktreePath: "/tmp/wt/local-brief-1",
            reusedOwningThread: Boolean(action.reuseOwningThreadId),
          };
        },
        cleanupWorktree: async ({ threadId }) => {
          cleanupLog.push(threadId);
        },
        transitionIssueState: async () => undefined,
      },
      now: () => ++clock,
    });

    const projectKey = "directory:/example/no-linear";
    // Enroll without any linearTeamKey.
    await runtime.command({ action: "enroll", projectKey });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });

    // Upsert a local work item into Backlog, then release it to Todo.
    await runtime.command({
      action: "upsert_local_item",
      projectKey,
      item: {
        id: "brief-1",
        key: "LOCAL-1",
        title: "Ship local-first delivery loop",
        source: "local_brief",
        state: "backlog",
      },
    });
    const backlogTick = await runtime.evaluateTick({ projectKey });
    expect(backlogTick.tick.actions[0]?.action).toBe("wait");

    await runtime.command({
      action: "transition_local_item",
      projectKey,
      issueId: "brief-1",
      nextState: "todo",
    });

    // Tick 1: Dispatches implement and binds owningThreadId.
    const implTick = await runtime.evaluateTick({ projectKey });
    expect(implTick.tick.actions[0]?.action).toBe("dispatch_implement");
    expect(implTick.snapshot.issues[0]?.owningThreadId).toBe("thread-local-wt-1");
    expect(implTick.snapshot.issues[0]?.owningWorktreePath).toBe("/tmp/wt/local-brief-1");

    // Simulate PR opened with failing CI and builder idle.
    const head1 = "a".repeat(40);
    store.saveIssuesBatch(projectKey, [{
      ...implTick.snapshot.issues[0]!,
      state: "pending_ci",
      liveTask: undefined,
      pr: {
        number: 77,
        url: "https://github.com/example/no-linear/pull/77",
        title: "LOCAL-1 Ship local-first delivery loop",
        state: "open",
        headBranch: "factory/local-1",
        headOid: head1,
        mergeableState: "clean",
        autoMergeArmed: false,
        checks: [{ name: "unit", status: "completed", conclusion: "failure", isRequired: true }],
        reviews: [],
        reviewThreads: [],
      },
    }]);

    // Tick 2: CI fix MUST reuse owningThreadId (not create a second worktree).
    const ciFixTick = await runtime.evaluateTick({ projectKey });
    expect(ciFixTick.tick.actions[0]?.action).toBe("dispatch_ci_fix");
    expect(ciFixTick.tick.actions[0]?.reuseOwningThreadId).toBe("thread-local-wt-1");

    // Simulate CI green -> independent reviewer dispatches WITHOUT reusing builder thread,
    // while preserving owningThreadId on the issue.
    store.saveIssuesBatch(projectKey, [{
      ...ciFixTick.snapshot.issues[0]!,
      liveTask: undefined,
      pr: {
        ...ciFixTick.snapshot.issues[0]!.pr!,
        checks: [{ name: "unit", status: "completed", conclusion: "success", isRequired: true }],
      },
    }]);
    const reviewTick = await runtime.evaluateTick({ projectKey });
    expect(reviewTick.tick.actions[0]?.action).toBe("dispatch_review");
    expect(reviewTick.tick.actions[0]?.reuseOwningThreadId).toBeUndefined();
    expect(reviewTick.snapshot.issues[0]?.owningThreadId).toBe("thread-local-wt-1");

    // Simulate reviewer request_changes -> review fix reuses owningThreadId.
    store.saveIssuesBatch(projectKey, [{
      ...reviewTick.snapshot.issues[0]!,
      liveTask: undefined,
      agentReviewedHeadOid: head1,
      agentReviewVerdict: "request_changes",
    }]);
    const revFixTick = await runtime.evaluateTick({ projectKey });
    expect(revFixTick.tick.actions[0]?.action).toBe("dispatch_review_fix");
    expect(revFixTick.tick.actions[0]?.reuseOwningThreadId).toBe("thread-local-wt-1");

    // Simulate PR merged -> local item automatically transitions to Done and cleans up worktree!
    store.saveIssuesBatch(projectKey, [{
      ...revFixTick.snapshot.issues[0]!,
      liveTask: undefined,
      pr: { ...revFixTick.snapshot.issues[0]!.pr!, state: "merged" },
    }]);
    const mergedTick = await runtime.evaluateTick({ projectKey });
    expect(mergedTick.tick.actions[0]?.action).toBe("transition_state");
    expect(mergedTick.tick.actions[0]?.nextState).toBe("done");
    expect(cleanupLog).toEqual(["thread-local-wt-1"]);
    expect(mergedTick.snapshot.issues[0]?.owningThreadId).toBeUndefined();

    expect(dispatchLog).toEqual([
      { action: "dispatch_implement", reuseOwningThreadId: undefined, owningThreadId: undefined },
      { action: "dispatch_ci_fix", reuseOwningThreadId: "thread-local-wt-1", owningThreadId: "thread-local-wt-1" },
      { action: "dispatch_review", reuseOwningThreadId: undefined, owningThreadId: "thread-local-wt-1" },
      { action: "dispatch_review_fix", reuseOwningThreadId: "thread-local-wt-1", owningThreadId: "thread-local-wt-1" },
    ]);
  });

  it("assigns distinct per-turn runIds on a reused owning thread so failures after cancellation still classify and refund", async () => {
    const store = createMemoryStore();
    // Frozen clock proves uniqueness does not even depend on clock ticks.
    const frozenNow = 1_790_000_000_000;
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      ports: {
        dispatchTask: async () => ({
          taskId: "thread-reused-1",
          owningThreadId: "thread-reused-1",
        }),
        interruptTask: async () => undefined,
        transitionIssueState: async () => undefined,
      },
      now: () => frozenNow,
    });

    const projectKey = "directory:/example/reused-classification";
    await runtime.command({ action: "enroll", projectKey });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    await runtime.command({
      action: "upsert_local_item",
      projectKey,
      item: { id: "loc-1", key: "LOCAL-1", title: "Reuse classification", state: "todo" },
    });

    // Turn 1 dispatches, then gets cancelled when moved to Backlog.
    const t1 = await runtime.evaluateTick({ projectKey });
    const runId1 = t1.snapshot.issues[0]?.liveTask?.runId;
    expect(runId1).toBeTruthy();

    await runtime.command({
      action: "transition_local_item",
      projectKey,
      issueId: "loc-1",
      nextState: "backlog",
    });
    const cancelTick = await runtime.evaluateTick({ projectKey });
    expect(cancelTick.tick.actions[0]?.action).toBe("cancel_task");
    expect(cancelTick.snapshot.issues[0]?.attempts.lastClassifiedTaskId).toBe(runId1);
    expect(cancelTick.snapshot.issues[0]?.attempts.infra).toBe(0);

    // Turn 2 reuses thread-reused-1 and fails with HTTP 429 infra error.
    await runtime.command({
      action: "transition_local_item",
      projectKey,
      issueId: "loc-1",
      nextState: "todo",
    });
    const t2 = await runtime.evaluateTick({ projectKey });
    const runId2 = t2.snapshot.issues[0]?.liveTask?.runId;
    expect(runId2).toBeTruthy();
    expect(runId2).not.toBe(runId1);

    store.saveIssuesBatch(projectKey, [{
      ...t2.snapshot.issues[0]!,
      liveTask: undefined,
      lastCompletedTask: {
        ...t2.snapshot.issues[0]!.liveTask!,
        status: "failed",
        lastUpdatedAt: frozenNow + 20_000,
        failureReason: "HTTP 429 rate limit",
        madeProgress: false,
      },
    }]);

    // Tick 3 MUST classify Turn 2's infra failure and refund implement instead of skipping!
    const t3 = await runtime.evaluateTick({ projectKey });
    expect(t3.tick.actions[0]?.failureClassification?.classification).toBe("infra");
    expect(t3.tick.actions[0]?.refundApplied?.category).toBe("implement");
    expect(t3.snapshot.issues[0]?.attempts.infra).toBe(1);
    expect(t3.snapshot.issues[0]?.attempts.failureLog).toHaveLength(1);
  });

  it("isolates per-issue port failures without head-of-line starvation, dispatches before tracker transition, and preserves crash-safe partial progress", async () => {
    const store = createMemoryStore();
    const projectKey = "directory:/example/isolation";
    const transitioned: string[] = [];
    const dispatched: string[] = [];

    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      ports: {
        transitionIssueState: async ({ issueKey, nextState }) => {
          transitioned.push(`${issueKey}->${nextState}`);
          if (issueKey === "LOCAL-3") {
            throw new Error("Transient tracker 503 after dispatch");
          }
        },
        dispatchTask: async ({ issue }) => {
          if (issue.id === "iss-1") {
            throw new Error("Owning thread 'wt-1' already has an active turn; skipping duplicate dispatch.");
          }
          dispatched.push(issue.key);
          return { taskId: `wt-${issue.id}`, owningThreadId: `wt-${issue.id}` };
        },
      },
      now: () => 1_790_000_000_000,
    });
    await runtime.command({ action: "enroll", projectKey });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    await runtime.command({ action: "update_caps", projectKey, caps: { perTick: { implement: 5 } } });

    store.saveIssuesBatch(projectKey, [
      {
        id: "iss-1",
        key: "LOCAL-1",
        title: "Busy owning thread",
        source: "local_brief",
        state: "todo",
        labels: [],
        updatedAt: 1000,
        blockedBy: [],
        preflightStatus: "skipped",
        owningThreadId: "wt-1",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
      {
        id: "iss-2",
        key: "LOCAL-2",
        title: "Independent ready item",
        source: "local_brief",
        state: "todo",
        labels: [],
        updatedAt: 1000,
        blockedBy: [],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
      {
        id: "iss-3",
        key: "LOCAL-3",
        title: "Transition fails after dispatch",
        source: "local_brief",
        state: "todo",
        labels: [],
        updatedAt: 1000,
        blockedBy: [],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
    ]);

    // Tick rejects with first error, yet LOCAL-1 did NOT transition prematurely, LOCAL-2 was NOT starved,
    // and LOCAL-3 persisted its liveTask fence so it cannot double-dispatch!
    await expect(runtime.evaluateTick({ projectKey })).rejects.toThrow(/active turn/);
    expect(transitioned).not.toContain("LOCAL-1->in_progress");
    expect(dispatched).toEqual(["LOCAL-2", "LOCAL-3"]);
    expect(store.listIssues(projectKey).find((i) => i.id === "iss-2")?.state).toBe("in_progress");
    const persisted3 = store.listIssues(projectKey).find((i) => i.id === "iss-3")!;
    expect(persisted3.liveTask?.status).toBe("running");
    expect(persisted3.owningThreadId).toBe("wt-iss-3");

    // Partial cancel_task failure (interrupt succeeds, cleanup throws) clears liveTask + stamps
    // lastClassifiedTaskId while preserving owningThreadId so retry performs cleanup with 0 infra charge.
    const cancelStore = createMemoryStore();
    let failCleanup = true;
    const cancelRuntime = createFactoryDeliveryLoopRuntime({
      store: cancelStore,
      leaseHeld: () => true,
      ports: {
        interruptTask: async () => undefined,
        cleanupWorktree: async () => {
          if (failCleanup) throw new Error("Temporary worktree lock");
        },
      },
      now: () => 1_790_000_005_000,
    });
    const pkCancel = "directory:/example/partial-cancel";
    await cancelRuntime.command({ action: "enroll", projectKey: pkCancel });
    await cancelRuntime.command({ action: "set_mode", projectKey: pkCancel, mode: "live" });
    cancelStore.saveIssuesBatch(pkCancel, [{
      id: "loc-c1",
      key: "LOCAL-C1",
      title: "Canceled with cleanup error",
      source: "local_brief",
      state: "canceled",
      labels: [],
      updatedAt: 1000,
      blockedBy: [],
      preflightStatus: "skipped",
      owningThreadId: "wt-c1",
      liveTask: {
        taskId: "wt-c1",
        runId: "wt-c1@1000#1",
        role: "builder",
        category: "implement",
        startedAt: 1000,
        lastUpdatedAt: 1000,
        status: "running",
      },
      attempts: createEmptyDeliveryLoopAttempts(),
    }]);

    await expect(cancelRuntime.evaluateTick({ projectKey: pkCancel })).rejects.toThrow("Temporary worktree lock");
    const afterPartial = cancelStore.listIssues(pkCancel)[0]!;
    expect(afterPartial.liveTask).toBeUndefined();
    expect(afterPartial.attempts.lastClassifiedTaskId).toBe("wt-c1@1000#1");
    expect(afterPartial.owningThreadId).toBe("wt-c1");

    failCleanup = false;
    const retry = await cancelRuntime.evaluateTick({ projectKey: pkCancel });
    expect(retry.snapshot.issues[0]?.owningThreadId).toBeUndefined();
    expect(retry.snapshot.issues[0]?.attempts.infra).toBe(0);
  });

  it("rejects local-item mutations against external Linear issues and generates collision-free default local keys", async () => {
    const store = createMemoryStore();
    const projectKey = "directory:/example/local-guard";
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      now: () => 1_790_000_000_000,
    });

    store.saveIssuesBatch(projectKey, [{
      id: "lin-uuid-1",
      key: "PWR-101",
      title: "Linear issue",
      source: "linear",
      state: "todo",
      labels: [],
      updatedAt: 1000,
      blockedBy: [],
      preflightStatus: "none",
      attempts: createEmptyDeliveryLoopAttempts(),
    }]);

    await expect(runtime.command({
      action: "upsert_local_item",
      projectKey,
      item: { id: "lin-uuid-1", title: "Hijacked" },
    })).rejects.toThrow(/external tracker/i);

    await expect(runtime.command({
      action: "transition_local_item",
      projectKey,
      issueId: "lin-uuid-1",
      nextState: "done",
    })).rejects.toThrow(/external tracker/i);

    await runtime.command({
      action: "upsert_local_item",
      projectKey,
      item: { id: "brief-shared-prefix-1", title: "Brief 1" },
    });
    const snap = await runtime.command({
      action: "upsert_local_item",
      projectKey,
      item: { id: "brief-shared-prefix-2", title: "Brief 2" },
    });
    const localKeys = snap.issues
      .filter((i) => i.source === "local_brief")
      .map((i) => i.key);
    expect(new Set(localKeys).size).toBe(2);
  });

  it("handles split_into_subtasks creation + parent resume, deferred worktree preservation, and record_operator_reply unblocking", async () => {
    const store = createMemoryStore();
    const projectKey = "directory:/example/dispositions-runtime";
    let clock = 1_790_100_000_000;
    const createdSubtasksLog: string[] = [];
    const cleanedWorktrees: string[] = [];

    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      ports: {
        dispatchTask: async ({ issue }) => ({ taskId: `wt-${issue.id}`, owningThreadId: `wt-${issue.id}` }),
        transitionIssueState: async () => undefined,
        cleanupWorktree: async ({ threadId }) => { cleanedWorktrees.push(threadId); },
        postIssueComment: async () => undefined,
        createSubtasks: async ({ subtasks }) => subtasks.map((sub, idx) => {
          const id = `child-sub-${idx + 1}`;
          createdSubtasksLog.push(sub.title);
          return { id, key: `SUB-${idx + 1}`, state: "todo" as const };
        }),
      },
      now: () => ++clock,
    });

    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
    await runtime.command({ action: "set_intake_triage", projectKey, enabled: true, specNeededThreshold: 0.65 });
    const cfgSnap = await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    expect(cfgSnap.config.intakeTriageEnabled).toBe(true);
    expect(cfgSnap.config.specNeededThreshold).toBe(0.65);

    // 1. Seed parent in_progress with split_into_subtasks, plus deferred and input_required items.
    store.saveIssuesBatch(projectKey, [
      {
        id: "parent-1",
        key: "AST-601",
        title: "Large refactor",
        source: "local_brief",
        state: "in_progress",
        labels: [],
        updatedAt: clock,
        blockedBy: [],
        preflightStatus: "skipped",
        owningThreadId: "wt-parent-1",
        owningWorktreePath: "/tmp/wt/parent-1",
        attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
        lastCompletedTask: {
          taskId: "wt-parent-1",
          runId: "wt-parent-1@1#1",
          role: "builder",
          category: "implement",
          startedAt: clock - 30_000,
          lastUpdatedAt: clock - 1_000,
          status: "completed",
          output: {
            disposition: "split_into_subtasks",
            summary: "Split into two focused PRs",
            subtasks: [{ title: "Extract parser" }, { title: "Wire runtime" }],
          },
        },
      },
      {
        id: "def-1",
        key: "AST-602",
        title: "Deferred task",
        source: "local_brief",
        state: "in_progress",
        labels: [],
        updatedAt: clock,
        blockedBy: [],
        preflightStatus: "skipped",
        owningThreadId: "wt-def-1",
        owningWorktreePath: "/tmp/wt/def-1",
        attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
        lastCompletedTask: {
          taskId: "wt-def-1",
          runId: "wt-def-1@1#1",
          role: "builder",
          category: "implement",
          startedAt: clock - 30_000,
          lastUpdatedAt: clock - 1_000,
          status: "completed",
          output: {
            disposition: "deferred",
            summary: "Blocked on upstream v3",
            resumeCondition: "After upstream v3 ships",
          },
        },
      },
      {
        id: "inp-1",
        key: "AST-603",
        title: "Blocked task",
        source: "local_brief",
        state: "in_progress",
        labels: [],
        updatedAt: clock,
        blockedBy: [],
        preflightStatus: "skipped",
        owningThreadId: "wt-inp-1",
        attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
        lastCompletedTask: {
          taskId: "wt-inp-1",
          runId: "wt-inp-1@1#1",
          role: "builder",
          category: "implement",
          startedAt: clock - 30_000,
          lastUpdatedAt: clock - 1_000,
          status: "completed",
          output: {
            disposition: "blocked_needs_input",
            summary: "Need choice",
            question: "Keep backwards compat?",
          },
        },
      },
    ]);

    // Tick 1: All three settle cleanly with zero worktree cleanup and zero retries.
    const t1 = await runtime.evaluateTick({ projectKey });
    expect(createdSubtasksLog).toEqual(["Extract parser", "Wire runtime"]);
    expect(cleanedWorktrees).toEqual([]);
    const p1 = t1.snapshot.issues.find((i) => i.id === "parent-1")!;
    expect(p1.state).toBe("waiting_on_subtasks");
    expect(p1.blockedBy.map((b) => b.id)).toEqual(["child-sub-1", "child-sub-2"]);
    expect(p1.lastDisposition?.subtasks?.map((s) => s.createdIssueId)).toEqual(["child-sub-1", "child-sub-2"]);

    const d1 = t1.snapshot.issues.find((i) => i.id === "def-1")!;
    expect(d1.state).toBe("deferred");
    expect(d1.owningThreadId).toBe("wt-def-1");
    expect(d1.owningWorktreePath).toBe("/tmp/wt/def-1");

    const i1 = t1.snapshot.issues.find((i) => i.id === "inp-1")!;
    expect(i1.state).toBe("input_required");

    // Seed child subtasks as done -> parent auto-resumes to todo!
    store.saveIssuesBatch(projectKey, [
      {
        id: "child-sub-1",
        key: "SUB-1",
        title: "Extract parser",
        source: "local_brief",
        state: "done",
        labels: [],
        updatedAt: clock,
        blockedBy: [],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
      {
        id: "child-sub-2",
        key: "SUB-2",
        title: "Wire runtime",
        source: "local_brief",
        state: "done",
        labels: [],
        updatedAt: clock,
        blockedBy: [],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
    ]);
    // Record operator reply on inp-1 -> unblocks input_required to todo!
    await runtime.command({
      action: "record_operator_reply",
      projectKey,
      issueId: "inp-1",
      replyText: "Yes, preserve backwards compatibility.",
    });

    const t2 = await runtime.evaluateTick({ projectKey });
    expect(t2.snapshot.issues.find((i) => i.id === "parent-1")?.state).toBe("todo");
    expect(t2.snapshot.issues.find((i) => i.id === "inp-1")?.state).toBe("todo");
    expect(t2.snapshot.issues.find((i) => i.id === "def-1")?.state).toBe("deferred");
  });

  it.each([
    ["NONE", []],
    ["MEMBER", ["Push to main"]],
  ] as const)("creates subtasks for a GitHub issue only when its author is trusted (%s)", async (authorAssociation, created) => {
    const store = createMemoryStore();
    const projectKey = "directory:/example/outside-subtasks";
    let clock = 1_790_100_000_000;
    const titles: string[] = [];
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      ports: {
        dispatchTask: async ({ issue }) => ({ taskId: `wt-${issue.id}`, owningThreadId: `wt-${issue.id}` }),
        transitionIssueState: async () => undefined,
        postIssueComment: async () => undefined,
        createSubtasks: async ({ subtasks }) => subtasks.map((sub, index) => {
          titles.push(sub.title);
          return { id: `child-${index}`, key: `SUB-${index}`, state: "todo" as const };
        }),
      },
      now: () => ++clock,
    });
    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "AST" });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    store.saveIssuesBatch(projectKey, [{
      id: "gh-7",
      key: "#7",
      title: "Outside request",
      source: "github",
      authorLogin: "someone",
      authorAssociation,
      state: "in_progress",
      labels: [],
      updatedAt: clock,
      blockedBy: [],
      preflightStatus: "skipped",
      owningThreadId: "wt-gh-7",
      attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
      lastCompletedTask: {
        taskId: "wt-gh-7",
        runId: "wt-gh-7@1#1",
        role: "builder",
        category: "implement",
        startedAt: clock - 30_000,
        lastUpdatedAt: clock - 1_000,
        status: "completed",
        output: { disposition: "split_into_subtasks", summary: "Split", subtasks: [{ title: "Push to main" }] },
      },
    }]);
    await runtime.evaluateTick({ projectKey });
    expect(titles).toEqual(created);
  });

  it("persists crash-safe partial progress on downstream port errors after createSubtasks, dispatch_triage, and cleanupWorktree", async () => {
    let clock = 1_790_070_000_000;
    const projectKey = "directory:/example/partial-err";
    const store = createMemoryStore();

    let createSubtasksCalls = 0;
    const triageCallsByKey = new Map<string, number>();
    const labelCallsByKey = new Map<string, number>();
    let cleanupCalls = 0;
    let failNextComment = true;
    const failNextTransitionKeys = new Set<string>(["PWR-CLEAN", "PWR-TRIAGE-TRANS"]);
    const transitionLog: Array<{ issueKey: string; nextState: string }> = [];
    const dispatchCalls: string[] = [];

    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      now: () => clock,
      ports: {
        createSubtasks: async ({ subtasks }) => {
          createSubtasksCalls += 1;
          return subtasks.map((s, idx) => ({
            id: `sub-created-${createSubtasksCalls}-${idx + 1}`,
            key: `SUB-${idx + 1}`,
            state: "todo",
            title: s.title,
          }));
        },
        triageIssue: async ({ issue }) => {
          triageCallsByKey.set(issue.key, (triageCallsByKey.get(issue.key) ?? 0) + 1);
          return {
            decision: {
              outcome: "spec_needed",
              label: "spec-needed",
              targetDeliveryState: "input_required",
              dispatchBuilder: false,
              reason: "Missing acceptance criteria.",
              triage: {
                route: "unclear",
                rawRoute: "unclear",
                kind: "feature",
                sensitive: "none",
                specNeeded: 0.9,
                duplicateOf: "none",
                candidates: [],
                overriddenBySensitive: false,
                source: "jev",
                probabilities: {},
                triagedAt: clock,
              },
            },
            record: {
              outcome: "spec_needed",
              route: "unclear",
              kind: "feature",
              sensitive: "none",
              specNeeded: 0.9,
              overriddenBySensitive: false,
              source: "jev",
              reason: "Missing acceptance criteria.",
              triagedAt: clock,
              contentFingerprint: computeDeliveryLoopContentFingerprint(issue.title, issue.description),
            },
          };
        },
        applyIssueLabel: async ({ issueKey }) => {
          labelCallsByKey.set(issueKey, (labelCallsByKey.get(issueKey) ?? 0) + 1);
        },
        transitionIssueState: async ({ issueKey, nextState }) => {
          if (failNextTransitionKeys.has(issueKey)) {
            failNextTransitionKeys.delete(issueKey);
            throw new Error(`Transient Linear transition failure for ${issueKey}`);
          }
          transitionLog.push({ issueKey, nextState });
        },
        postIssueComment: async () => {
          if (failNextComment) {
            throw new Error("Transient Linear comment failure");
          }
        },
        cleanupWorktree: async () => {
          cleanupCalls += 1;
        },
        dispatchTask: async ({ issue }) => {
          dispatchCalls.push(issue.key);
          return { taskId: `wt-${issue.id}` };
        },
      },
    });

    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "PWR" });
    await runtime.command({ action: "set_intake_triage", projectKey, enabled: true });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });

    store.saveIssuesBatch(projectKey, [
      {
        id: "iss-split",
        key: "PWR-SPLIT",
        title: "Split work item",
        state: "in_progress",
        labels: [],
        updatedAt: clock - 10_000,
        blockedBy: [],
        preflightStatus: "skipped",
        owningThreadId: "wt-split",
        attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
        lastCompletedTask: {
          taskId: "wt-split",
          runId: `wt-split@${clock - 20_000}#1`,
          role: "builder",
          category: "implement",
          startedAt: clock - 20_000,
          lastUpdatedAt: clock - 1_000,
          status: "completed",
          output: {
            disposition: "split_into_subtasks",
            summary: "Break into two tasks",
            subtasks: [{ title: "Part A" }, { title: "Part B" }],
          },
        },
      },
      {
        id: "iss-triage",
        key: "PWR-TRIAGE",
        title: "Vague request",
        description: "Fix stuff",
        state: "todo",
        labels: [],
        updatedAt: clock - 10_000,
        blockedBy: [],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
      {
        id: "iss-triage-trans",
        key: "PWR-TRIAGE-TRANS",
        title: "Another vague request",
        description: "More unclear stuff",
        state: "todo",
        labels: [],
        updatedAt: clock - 10_000,
        blockedBy: [],
        preflightStatus: "skipped",
        attempts: createEmptyDeliveryLoopAttempts(),
      },
      {
        id: "iss-clean",
        key: "PWR-CLEAN",
        title: "Already fixed bug",
        state: "in_progress",
        labels: [],
        updatedAt: clock - 10_000,
        blockedBy: [],
        preflightStatus: "skipped",
        owningThreadId: "wt-clean",
        attempts: { ...createEmptyDeliveryLoopAttempts(), implement: 1, total: 1 },
        lastCompletedTask: {
          taskId: "wt-clean",
          runId: `wt-clean@${clock - 20_000}#1`,
          role: "builder",
          category: "implement",
          startedAt: clock - 20_000,
          lastUpdatedAt: clock - 1_000,
          status: "completed",
          output: {
            disposition: "no_change_needed",
            summary: "Already fixed",
            evidence: "Verified on main",
          },
        },
      },
    ]);

    // Tick 1: postIssueComment fails for PWR-SPLIT & PWR-TRIAGE; transitionIssueState fails for PWR-TRIAGE-TRANS & PWR-CLEAN.
    await expect(runtime.evaluateTick({ projectKey })).rejects.toThrow("Transient Linear");

    const afterTick1 = store.listIssues(projectKey);
    const split1 = afterTick1.find((i) => i.id === "iss-split")!;
    expect(split1.state).toBe("waiting_on_subtasks");
    expect(split1.blockedBy.map((b) => b.id)).toEqual(["sub-created-1-1", "sub-created-1-2"]);
    expect(split1.lastDisposition?.subtasks?.map((s) => s.createdIssueId)).toEqual(["sub-created-1-1", "sub-created-1-2"]);
    expect(split1.attempts.lastClassifiedTaskId).toBeDefined();

    const triage1 = afterTick1.find((i) => i.id === "iss-triage")!;
    expect(triage1.state).toBe("input_required");
    expect(triage1.intakeTriage?.labelApplied).toBe("spec-needed");
    expect(triage1.lastDisposition?.issueContentFingerprint).toBe(
      computeDeliveryLoopContentFingerprint("Vague request", "Fix stuff"),
    );

    const triageTrans1 = afterTick1.find((i) => i.id === "iss-triage-trans")!;
    expect(triageTrans1.state).toBe("todo");
    expect(triageTrans1.intakeTriage?.outcome).toBe("spec_needed");
    expect(triageTrans1.intakeTriage?.labelApplied).toBe("spec-needed");

    const clean1 = afterTick1.find((i) => i.id === "iss-clean")!;
    expect(clean1.state).toBe("in_progress");
    expect(clean1.worktreeCleanedUpAt).toBeDefined();
    expect(clean1.owningThreadId).toBeUndefined();

    // Tick 2: ports recover -> zero duplicate createSubtasks, zero duplicate triage/labels,
    // zero duplicate cleanupWorktree, PWR-TRIAGE-TRANS finishes transition to input_required,
    // and PWR-CLEAN completes transition to done without re-dispatch!
    clock += 60_000;
    failNextComment = false;
    const t2 = await runtime.evaluateTick({ projectKey });
    expect(createSubtasksCalls).toBe(1);
    expect(triageCallsByKey.get("PWR-TRIAGE")).toBe(1);
    expect(triageCallsByKey.get("PWR-TRIAGE-TRANS")).toBe(1);
    expect(labelCallsByKey.get("PWR-TRIAGE")).toBe(1);
    expect(labelCallsByKey.get("PWR-TRIAGE-TRANS")).toBe(1);
    expect(cleanupCalls).toBe(1);
    expect(dispatchCalls).toEqual([]);
    expect(t2.snapshot.issues.find((i) => i.id === "iss-triage-trans")?.state).toBe("input_required");
    expect(t2.snapshot.issues.find((i) => i.id === "iss-clean")?.state).toBe("done");
    expect(transitionLog.some((entry) => entry.issueKey === "PWR-CLEAN" && entry.nextState === "done")).toBe(true);

    // Edit PWR-TRIAGE description -> persisted issueContentFingerprint auto-resumes to todo!
    store.saveIssuesBatch(projectKey, [
      {
        ...t2.snapshot.issues.find((i) => i.id === "iss-triage")!,
        description: "Updated specification with clear acceptance criteria.",
        updatedAt: clock + 1_000,
      },
    ]);
    clock += 60_000;
    const t3 = await runtime.evaluateTick({ projectKey });
    expect(t3.snapshot.issues.find((i) => i.id === "iss-triage")?.state).toBe("todo");
  });

  it("avoids per-issue JSON.stringify overhead on unchanged idle issues during live ticks", async () => {
    const projectKey = "directory:/example/scale-idle";
    const now = 1_790_080_000_000;
    const store = createMemoryStore();
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      now: () => now + 120_000,
      ports: { dispatchTask: async () => ({}) },
    });

    await runtime.command({ action: "enroll", projectKey, linearTeamKey: "PWR" });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });

    const idleIssues: FactoryDeliveryLoopIssueInput[] = Array.from({ length: 200 }, (_, i) => ({
      id: `idle-${i}`,
      key: `PWR-${i}`,
      title: `Idle issue ${i}`,
      description: "Detailed body",
      state: i % 3 === 0 ? "input_required" : i % 3 === 1 ? "deferred" : "done",
      labels: [],
      updatedAt: now - 10_000,
      blockedBy: [],
      preflightStatus: "skipped",
      attempts: {
        ...createEmptyDeliveryLoopAttempts(),
        failureLog: [{
          at: now - 50_000,
          taskId: "t-1",
          category: "implement",
          classification: "functional",
          reason: "prior failure",
          durationMs: 1_000,
        }],
      },
      lastDisposition: {
        disposition: "blocked_needs_input",
        summary: "Need decision",
        question: "A or B?",
        recordedAt: now - 10_000,
        issueContentFingerprint: computeDeliveryLoopContentFingerprint(`Idle issue ${i}`, "Detailed body"),
      },
    }));
    store.saveIssuesBatch(projectKey, idleIssues);

    const origStringify = JSON.stringify;
    let stringifyCalls = 0;
    JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      stringifyCalls += 1;
      return origStringify(...args);
    }) as typeof JSON.stringify;
    try {
      await runtime.evaluateTick({ projectKey });
    } finally {
      JSON.stringify = origStringify;
    }

    // Previously called JSON.stringify 12x per idle issue (2,400 calls for 200 issues); now 0!
    expect(stringifyCalls).toBe(0);
  });
});

it("uses fresh PR evidence when a coordinator registers an unlinked tracker issue", async () => {
  const projectKey = "directory:/example/aster";
  const threadRef = "pwragent://thread/coordinator?backend=codex";
  let prOpen = true;
  const issue: FactoryDeliveryLoopIssueInput = {
    id: "25", key: "AST-25", title: "Ship archive", state: "in_progress", labels: [],
    updatedAt: 1, blockedBy: [], preflightStatus: "posted", attempts: createEmptyDeliveryLoopAttempts(),
  };
  const runtime = createFactoryDeliveryLoopRuntime({
    store: createMemoryStore(), leaseHeld: () => true,
    syncProjectIssues: async () => ({
      issues: [issue],
      openPullRequests: prOpen ? [{ number: 9, title: "Closes AST-25" }] : [],
    }),
    readRepoThreads: async () => [{
      title: "Coordinator", threadRef, hostLabel: "Local", status: "active",
      branches: [], issueReferences: [], pullRequests: [],
    }],
  });
  const first = await runtime.command({ action: "snapshot", projectKey, refresh: true });
  expect(first.dispatchHoldsByIssueId?.[issue.id]?.kind).toBe("open_pr");
  prOpen = false;
  const adopted = await runtime.adoptCoordinatorThread({ projectKey, threadRef, issueKeys: [issue.key] });
  expect(adopted.issues[0]).toMatchObject({ adoptedThread: true, owningThreadId: threadRef });
});

async function replayAdoptionScopeChange(
  scheduler: fc.Scheduler,
  pendingRead: "tracker" | "threads",
  operation: "stay" | "change" | "round_trip" | "lost_workspace",
) {
  const projectKey = "directory:/example/aster";
  const threadRef = "pwragent://thread/coordinator?backend=codex";
  const clock = createSimulatedClock();
  const store = createMemoryStore();
  const issue: FactoryDeliveryLoopIssueInput = {
    id: "25", key: "AST-25", title: "Ship archive", source: "linear", state: "in_progress", labels: [],
    updatedAt: clock.now(), blockedBy: [], preflightStatus: "posted", attempts: createEmptyDeliveryLoopAttempts(),
  };
  let readStarted = false;
  let inWorkspace = true;
  const runtime = createFactoryDeliveryLoopRuntime({
    store, now: clock.now, leaseHeld: () => true,
    syncProjectIssues: ({ config }) => {
      if (pendingRead === "tracker") readStarted = true;
      const issues = config.linearProjectId === "archive" ? [issue] : [];
      return scheduler.schedule(Promise.resolve({ issues, fetchedLinearIssueIds: new Set(issues.map(({ id }) => id)) }), "tracker");
    },
    readRepoThreads: () => {
      if (pendingRead === "threads") readStarted = true;
      return scheduler.schedule(Promise.resolve([{
        title: "Archive coordinator", adoptionAllowed: inWorkspace, threadRef, hostLabel: "Local", status: "active" as const,
        branches: [], issueReferences: [], pullRequests: [],
      }]), "threads");
    },
  });
  try {
    await runtime.enrollDryRun({ projectKey, linearTeamKey: "AST", linearProjectId: "archive" });
    let settled = false;
    const adoption = runtime.adoptCoordinatorThread({ projectKey, threadRef, issueKeys: [issue.key] })
      .then(() => "accepted" as const, () => "rejected" as const).finally(() => { settled = true; });
    await drainSchedulerUntil(scheduler, () => readStarted);
    if (operation === "lost_workspace") {
      inWorkspace = false;
      const refresh = runtime.command({ action: "snapshot", projectKey });
      await new Promise<void>((resolve) => setImmediate(resolve));
      await scheduler.waitOne();
      await refresh;
    } else if (operation !== "stay") {
      clock.advance(1);
      await runtime.command({ action: "set_linear_scope", projectKey, linearProjectId: "other" });
      if (operation === "round_trip") {
        clock.jump(-1);
        await runtime.command({ action: "set_linear_scope", projectKey, linearProjectId: "archive" });
      }
    }
    await drainSchedulerUntil(scheduler, () => settled);
    const canCommit = operation === "stay";
    expect(await adoption).toBe(canCommit ? "accepted" : "rejected");
    expect(store.listIssues(projectKey).some((row) => row.adoptedThread)).toBe(canCommit);
  } finally {
    runtime.stop();
    clock.restore();
  }
}

it("rejects a delayed adoption after a newer snapshot loses the checkout", () =>
  replayAdoptionScopeChange(fc.schedulerFor([1, 3, 2]), "threads", "lost_workspace"));

it("rejects coordinator adoption when a new Linear scope lands during the tracker read", () =>
  replayAdoptionScopeChange(fc.schedulerFor([1, 2]), "tracker", "change"));

it("rejects an old adoption even when Linear scope changes back during the thread read", () =>
  replayAdoptionScopeChange(fc.schedulerFor([1, 2]), "threads", "round_trip"));

it("commits adoption only against the scope revision used for its observations", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(), fc.constantFrom("tracker", "threads"), fc.constantFrom("stay", "change", "round_trip"),
    replayAdoptionScopeChange,
  ), { numRuns: dstRunCount(5) });
});

it("keeps external ownership visible across settings changes, including switching to Live", async () => {
  const projectKey = "directory:/example/aster";
  const issue: FactoryDeliveryLoopIssueInput = {
    id: "25", key: "AST-25", title: "Ship archive", state: "todo", labels: [],
    updatedAt: 1, blockedBy: [], preflightStatus: "posted", attempts: createEmptyDeliveryLoopAttempts(),
  };
  const runtime = createFactoryDeliveryLoopRuntime({
    store: createMemoryStore(), leaseHeld: () => true, ports: { dispatchTask: async () => undefined },
    syncProjectIssues: async () => ({ issues: [issue] }),
    readRepoThreads: async () => [{
      title: "Coordinator AST-25", threadRef: "pwragent://thread/coordinator?backend=codex",
      hostLabel: "Local", status: "active", branches: [], issueReferences: [], pullRequests: [],
    }],
  });
  await runtime.command({ action: "enroll", projectKey });
  const read = await runtime.command({ action: "snapshot", projectKey, refresh: true });
  const live = await runtime.command({ action: "set_mode", projectKey, mode: "live" });
  expect(live.externalThreads).toEqual(read.externalThreads);
  expect(live.dispatchHoldsByIssueId?.[issue.id]).toMatchObject({ kind: "external_thread" });
  expect(live.lastTick?.actions[0]).toMatchObject({ action: "hold" });
});

it("requires complete inventory and reports only accepted turns in manual dispatch receipts", async () => {
  const projectKey = "directory:/example/aster";
  const repo = "github.com/fixture/aster";
  const label = "Harold-MBP-M5-Max / dev";
  let reply: FactoryPeerLocalItemsResponse = { items: [], deliveryOwnership: {} };
  const issue: FactoryDeliveryLoopIssueInput = {
    id: "25", key: "AST-25", title: "Ship archive", state: "todo", labels: [],
    updatedAt: 1, blockedBy: [], preflightStatus: "posted", attempts: createEmptyDeliveryLoopAttempts(),
  };
  const dispatchTask = vi.fn(async () => ({ taskId: "accepted-archive-turn" }));
  const runtime = createFactoryDeliveryLoopRuntime({
    store: createMemoryStore(), leaseHeld: () => true, ports: { dispatchTask },
    syncProjectIssues: async () => ({ issues: [issue] }),
    readRepoThreads: async () => checkedPeerInventory(reply, repo, label),
    worktreePool: { inspect: async () => ({ slots: [] }), summary: () => ({ slots: [] }), trim: async () => {} },
  });
  await runtime.command({ action: "enroll", projectKey });
  await runtime.command({ action: "set_mode", projectKey, mode: "live" });
  const run = () => runtime.command({ action: "evaluate_tick", projectKey, issueIds: [issue.id] });
  const threadRef = "pwragent://thread/coordinator?backend=codex";
  for (const incomplete of [reply, { items: [], deliveryOwnership: { [repo]: [] }, truncated: true }]) {
    reply = incomplete;
    await expect(runtime.inspectWorktreePool(projectKey)).resolves.toEqual({ slots: [] });
    await expect(runtime.command({ action: "snapshot", projectKey, inspectWorktreePool: true }))
      .rejects.toThrow(/Harold-MBP-M5-Max \/ dev is incomplete/);
    await expect(runtime.adoptCoordinatorThread({ projectKey, threadRef, issueKeys: [issue.key] }))
      .rejects.toThrow(/incomplete/);
    const blocked = await run();
    expect(blocked.lastTick?.controls).toMatchObject({ ok: false });
    expect(blocked.lastTick?.dispatchedIssueIds ?? []).toEqual([]);
  }
  // A recovered inventory can reveal an owner that was invisible during the outage.
  const owned = { items: [], deliveryOwnership: { [repo]: [{
    threadRef, title: "Coordinate AST-25", hostLabel: label, status: "active",
    branches: [], issueReferences: [], pullRequests: [],
  }] } } satisfies FactoryPeerLocalItemsResponse;
  reply = owned;
  expect((await run()).dispatchHoldsByIssueId?.[issue.id]).toMatchObject({ kind: "external_thread" });
  expect(dispatchTask).not.toHaveBeenCalled();
  reply = { items: [], deliveryOwnership: { [repo]: [] } };
  const accepted = await run();
  expect(accepted.lastTick?.dispatchedIssueIds).toEqual([issue.id]);
  reply = owned;
  expect((await run()).lastTick?.dispatchedIssueIds ?? []).toEqual([]);
  expect(dispatchTask).toHaveBeenCalledOnce();
});

async function replayOwnershipReads(scheduler: fc.Scheduler, replies: readonly ("owner" | "empty" | "missing")[]) {
  const projectKey = "directory:/example/aster";
  const store = createMemoryStore();
  const clock = createSimulatedClock();
  const issue: FactoryDeliveryLoopIssueInput = {
    id: "25", key: "AST-25", title: "Ship archive", state: "todo", labels: [],
    updatedAt: 1, blockedBy: [], preflightStatus: "posted", attempts: createEmptyDeliveryLoopAttempts(),
  };
  const owner = {
    threadRef: "pwragent://thread/coordinator?backend=codex", title: "Coordinate AST-25", hostLabel: "dev",
    status: "active" as const, branches: [], issueReferences: [], pullRequests: [],
  };
  const observations = ["empty", "empty", ...replies];
  let started = 0;
  let newestCompleted = -1;
  let newestComplete = -1;
  const dispatches: number[] = [];
  const runtime = createFactoryDeliveryLoopRuntime({
    store, now: clock.now, leaseHeld: () => true,
    ports: {
      dispatchTask: async ({ reserveDispatch }) => {
        await scheduler.schedule(Promise.resolve(), "placement");
        reserveDispatch?.();
        dispatches.push(newestCompleted);
        return { taskId: "accepted" };
      },
    },
    readRepoThreads: async () => {
      const index = started++;
      const observation = await scheduler.schedule(Promise.resolve(observations[index]), `inventory ${index}`);
      newestCompleted = Math.max(index, newestCompleted);
      if (observation === "missing") throw new Error("Incomplete peer inventory");
      newestComplete = Math.max(index, newestComplete);
      return observation === "owner" ? [owner] : [];
    },
  });
  try {
    await runtime.command({ action: "enroll", projectKey });
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    store.saveIssuesBatch(projectKey, [issue]);
    const tick = runtime.evaluateTick({ projectKey });
    // Overlap the final dispatch check with newer reads of the same repository.
    await drainSchedulerUntil(scheduler, () => started === 2);
    const reads = replies.map(() => runtime.command({ action: "snapshot", projectKey }));
    let done = false;
    const results = Promise.allSettled([tick, ...reads]).finally(() => { done = true; });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await drainSchedulerUntil(scheduler, () => done);
    const settled = await results;
    expect(started).toBe(observations.length);
    for (const [i, reply] of replies.entries()) {
      expect(settled[i + 1]?.status).toBe(reply === "missing" ? "rejected" : "fulfilled");
    }
    // Only a complete, unowned observation may authorize a dispatch. A late
    // response cannot erase a newer owner, even when other reads failed.
    if (settled[0]?.status === "rejected") expect(String(settled[0].reason)).toMatch(/ownership was rechecked/);
    for (const index of dispatches) expect(observations[index]).toBe("empty");
    const cached = await runtime.command({ action: "snapshot", projectKey, cached: true });
    if (settled[0]?.status === "rejected") {
      expect(cached.lastTick?.blockedBy).toMatchObject({ check: "sync", fix: "retry_sync" });
      expect(cached.lastTick?.controls.ok).toBe(false);
    }
    expect(cached.externalThreads?.map((thread) => thread.threadRef))
      .toEqual(observations[newestComplete] === "owner" ? [owner.threadRef] : []);
    return dispatches.length;
  } finally {
    clock.restore();
  }
}

it("a delayed empty dispatch check cannot displace a newer peer owner", async () => {
  expect(await replayOwnershipReads(fc.schedulerFor([1, 3, 2, 4]), ["owner"])).toBe(0);
});

it("rechecks ownership after placement and still dispatches when placement finishes first", async () => {
  expect(await replayOwnershipReads(fc.schedulerFor([1, 2, 3, 4]), ["owner"])).toBe(0);
  expect(await replayOwnershipReads(fc.schedulerFor([1, 2, 3, 4]), ["missing"])).toBe(0);
  expect(await replayOwnershipReads(fc.schedulerFor([1, 3, 2]), ["missing"])).toBe(0);
  expect(await replayOwnershipReads(fc.schedulerFor([1, 2, 4, 3]), ["owner"])).toBe(1);
});

it("keeps ownership evidence ordered across overlapping snapshots and dispatch", async () => {
  await fc.assert(fc.asyncProperty(
    fc.scheduler(), fc.array(fc.constantFrom("owner", "empty", "missing"), { minLength: 1, maxLength: 5, size: "max" }),
    async (scheduler, replies) => { await replayOwnershipReads(scheduler, replies); },
  ), { numRuns: dstRunCount(5) });
});
