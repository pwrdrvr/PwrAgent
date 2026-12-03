import { describe, expect, it, vi } from "vitest";
import type { FactoryDeliveryLoopStore } from "@pwragent/owner-core/factory-delivery-loop";
import {
  createEmptyDeliveryLoopAttempts,
  type FactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
} from "@pwragent/shared/factory-delivery-loop";
import { createFactoryDeliveryLoopRuntime } from "../factory/factory-delivery-loop-runtime";

function createMemoryStore(): FactoryDeliveryLoopStore {
  const configs = new Map<string, FactoryDeliveryLoopConfig>();
  const issues = new Map<string, FactoryDeliveryLoopIssueInput[]>();
  return {
    readConfig: (projectKey) => configs.get(projectKey),
    saveConfig: (config) => {
      configs.set(config.projectKey, config);
      return true;
    },
    listIssues: (projectKey) => issues.get(projectKey) ?? [],
    saveIssuesBatch: (projectKey, next) => {
      issues.set(projectKey, [...next]);
      return next.length;
    },
  };
}

describe("factory-delivery-loop-runtime", () => {
  it("enrolls strictly in dry_run first, blocks live switch before enrollment, and resets re-enroll to dry_run", async () => {
    const store = createMemoryStore();
    let clock = 1_790_000_000_000;
    const runtime = createFactoryDeliveryLoopRuntime({
      store,
      leaseHeld: () => true,
      readLinearTeamKey: async () => "AST",
      now: () => ++clock,
    });
    const projectKey = "directory:/example/aster";

    const initial = await runtime.command({ action: "snapshot", projectKey });
    expect(initial.linearConnected).toBe(true);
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

    // Switch to live and run tick: disarm must precede dispatch.
    await runtime.command({ action: "set_mode", projectKey, mode: "live" });
    const liveRes = await runtime.evaluateTick({ projectKey });
    expect(liveRes.tick.dryRun).toBe(false);
    expect(callOrder).toEqual(["disarm", "dispatch"]);
    expect(liveRes.snapshot.issues[0]?.pr?.autoMergeArmed).toBe(false);
    expect(liveRes.snapshot.issues[0]?.autoMergeDisarmed?.prNumber).toBe(428);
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
});
