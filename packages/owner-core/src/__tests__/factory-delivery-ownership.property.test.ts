import fc from "fast-check";
import { expect, it } from "vitest";
import {
  createEmptyDeliveryLoopAttempts,
  defaultFactoryDeliveryLoopConfig,
  type FactoryDeliveryLoopIssueInput,
} from "@pwragent/shared/factory-delivery-loop";
import { deriveFactoryDryRunPlan } from "@pwragent/shared/factory-guided-setup";
import { projectFactoryDeliveryOwnership, type FactoryRepoThread } from "../factory-delivery-ownership";
import { evaluateDeliveryLoopTick } from "../factory-delivery-loop";

const projectKey = "directory:/mock/aster";

function makeIssue(n: number): FactoryDeliveryLoopIssueInput {
  return {
    id: `id-${n}`,
    key: `AST-${n}`,
    title: `Deliver feature ${n}`,
    source: "linear",
    state: "todo",
    blockedBy: [],
    labels: [],
    preflightStatus: "posted",
    updatedAt: 1,
    attempts: createEmptyDeliveryLoopAttempts(),
  };
}

it("visits thread evidence linearly as both the thread and issue sets grow", () => {
  for (const size of [10, 100, 1_000]) {
    let reads = 0;
    const issues = Array.from({ length: size }, (_, n) => makeIssue(n + 1));
    const threads = issues.map(({ key }, n): FactoryRepoThread => ({
      threadRef: `pwragent://thread/thread-${n}?backend=codex`,
      get title() { reads += 1; return `Coordinate ${key}`; },
      hostLabel: "Mac",
      status: "idle",
      branches: [],
      issueReferences: [],
      pullRequests: [],
    }));
    const { holds } = projectFactoryDeliveryOwnership({
      issues, threads, openPullRequests: [], trackUnownedInProgress: true,
    });
    expect(holds.size).toBe(size);
    expect(reads).toBeGreaterThanOrEqual(size);
    expect(reads).toBeLessThanOrEqual(4 * size);
  }
});

it("projects the same exact issue-key holds in owner dispatch and the Backlog dry-run plan", () => {
  fc.assert(fc.property(fc.integer({ min: 1, max: 99 }), fc.boolean(), (n, fromPr) => {
    const issue = makeIssue(n);
    const different = makeIssue(n * 10);
    const issues = [issue, different];
    const threads: FactoryRepoThread[] = fromPr ? [] : [{
      threadRef: "pwragent://thread/control?backend=codex",
      title: "Review pending",
      hostLabel: "Peer",
      status: "active",
      branches: [],
      issueReferences: [`https://linear.app/aster/issue/${issue.key}`],
      pullRequests: [],
    }];
    const ownership = projectFactoryDeliveryOwnership({
      issues, threads, openPullRequests: fromPr ? [{ number: 8, title: `Deliver ${issue.key}` }] : [],
      trackUnownedInProgress: true,
    });
    const config = { ...defaultFactoryDeliveryLoopConfig(projectKey), enrolled: true };
    const tick = evaluateDeliveryLoopTick({ config, issues, now: 1, dispatchHolds: ownership.holds });
    const plan = deriveFactoryDryRunPlan({
      projectKey, now: 1, ownerLabel: "Fixture",
      snapshot: {
        config, projectKey, issues, linearConnected: true, liveExecutionAvailable: true,
        lastTick: tick, dispatchHoldsByIssueId: Object.fromEntries(ownership.holds),
      },
    });
    const decision = tick.actions.find((action) => action.issueId === issue.id);
    const planned = plan.rows.find((row) => row.key === issue.id);
    expect(decision?.action).toBe("hold");
    expect(planned?.why).toBe(decision?.reason);
    expect(planned?.dispatchHold).toEqual(decision?.dispatchHold);
    expect(tick.actions.find((action) => action.issueId === different.id)?.action).toBe("dispatch_implement");
  }), { numRuns: 5 });
});
