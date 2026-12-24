import { isDeepStrictEqual } from "node:util";
import * as fc from "fast-check";
import { expect, it } from "vitest";
import { awaitsSetupApproval, factorySetupGrants, type FactorySetupGrant, setupNextStep, type SetupProposal } from "@pwragent/shared/setup-proposal";
import { agent, approve, caller, fixture, project } from "./helpers/setup-proposal-fixture";

const modelHolds = ["Select an explicit investigation model.", "Select an explicit review model.", "Select an explicit repair model."];
const semiAutoHolds = [...modelHolds, "Confirm the new Jev and coding model costs in Factory after changing the route.",
  "Authorize a daily budget and confirm a per-turn maximum within it."];

/** The M4 operator's project: four grants can be applied and semi-auto cannot. */
function deadEnd() {
  const f = fixture();
  f.ports.candidate = async () => agent;
  const applied: FactorySetupGrant[] = ["pr_late", "route_jev", "open_ready_pr", "repair_push"];
  const setting = (grant: FactorySetupGrant) => ({ grant, setting: grant, before: null, after: "on" });
  f.plan.requiredGrants = [...applied, "semi_auto"];
  f.plan.changes = f.plan.requiredGrants.map(setting);
  f.plan.prerequisites = semiAutoHolds.map((reason) => ({ grant: "semi_auto" as const, reason }));
  f.ports.apply = async (_, grants, authorize) => {
    await authorize();
    f.effects.applied.push([...grants]);
    // The owner re-reads after saving: only the blocked grant is left to propose.
    f.plan.requiredGrants = ["semi_auto"];
    f.plan.changes = [setting("semi_auto")];
    f.plan.revision = "saved";
    return { status: "partial", readback: applied.map((grant) => ({ setting: grant, value: "on" })),
      remaining: semiAutoHolds.map((reason) => ({ grant: "semi_auto" as const, reason })) };
  };
  return { ...f, applied };
}

it("does not advance the version when a refresh offers the operator nothing new", async () => {
  const f = deadEnd();
  const partial = await f.operator.decide(approve(await f.requester.request(caller, project), f.applied));
  expect(partial).toMatchObject({ status: "partial", version: 1 });
  let current = partial;
  for (let click = 0; click < 4; click++) {
    current = await f.operator.decide({ action: "refresh", id: current.id, version: current.version });
    expect(current).toEqual(partial);
  }
  expect(f.effects.wakes).toHaveLength(1);
});

async function applyFour(f: ReturnType<typeof deadEnd>) {
  return f.operator.decide(approve(await f.requester.request(caller, project), f.applied));
}

it("offers the remainder once its inputs exist, and keeps what was already applied", async () => {
  const f = deadEnd();
  const partial = await applyFour(f);
  f.plan.prerequisites = [];
  const next = await f.operator.decide({ action: "refresh", id: partial.id, version: 1 });
  expect(next).toMatchObject({ version: 2, status: "pending", approvedGrants: [],
    applied: { version: 1, grants: f.applied, readback: partial.outcome!.readback } });
  expect(setupNextStep(next)).toBe("approve");
  await expect(f.operator.decide(approve(partial, ["semi_auto"]))).rejects.toThrow("version changed");
  f.ports.apply = async (_, grants, authorize) => {
    await authorize();
    f.effects.applied.push([...grants]);
    return { status: "applied", readback: [{ setting: "autopilot", value: "semi_auto" }], remaining: [] };
  };
  const decision = approve(next, ["semi_auto"]);
  // Two mirrors can submit the same click. The owner applies it once.
  await Promise.allSettled([f.operator.decide(decision), f.operator.decide(decision)]);
  const [done] = await f.operator.list();
  expect(done).toMatchObject({ version: 2, status: "applied", applied: { version: 1 } });
  expect(f.effects.applied).toEqual([f.applied, ["semi_auto"]]);
});

it("lets the operator set a daily limit while semi-auto still waits, without a refresh loop", async () => {
  const f = deadEnd();
  f.plan.optIns = [{ grant: "daily_spend", setting: "dailySpendUsd", before: 0, after: 5 }];
  f.plan.spending = {
    period: "utc_day", scope: "project", currentDailyUsd: 0, offeredDailyUsd: 5, limits: [{ source: "default", usd: 25 }],
    codingTurns: { confirmed: false }, holds: [],
    requestCeilings: { threadsPerProjectDay: 1, turnsPerThreadDay: 1, decisionsPerThreadDay: 1 },
  };
  const partial = await applyFour(f);
  const reopened = await f.operator.decide({ action: "refresh", id: partial.id, version: 1 });
  expect(reopened).toMatchObject({ version: 2, status: "blocked" });
  for (let click = 0; click < 3; click++) {
    expect(await f.operator.decide({ action: "refresh", id: partial.id, version: 2 })).toEqual(reopened);
  }
  // An optional limit is not an approval the operator owes, so nothing asks for one.
  expect(awaitsSetupApproval(reopened)).toBe(false);
  await expect(f.operator.decide(approve(reopened, ["semi_auto"]))).rejects.toThrow("unblocked");
  await expect(f.operator.decide(approve(reopened, ["daily_spend"]))).rejects.toThrow("above $0");
  await f.operator.decide({ ...approve(reopened, ["daily_spend"]), spending: { dailyUsd: 3 } });
  expect(f.effects.applied).toEqual([f.applied, ["daily_spend"]]);
});

it("expires a blocked request on time and then numbers a new one", async () => {
  const f = deadEnd();
  f.plan.requiredGrants = ["semi_auto"];
  f.plan.changes = f.plan.changes.filter(({ grant }) => grant === "semi_auto");
  let now = 1_000;
  f.ports.now = () => now;
  const blocked = await f.requester.request(caller, project);
  expect(blocked).toMatchObject({ status: "blocked", version: 1 });
  now = blocked.expiresAt - 1;
  // Checking again is not a way to hold a request open past its limit.
  expect(await f.operator.decide({ action: "refresh", id: blocked.id, version: 1 })).toEqual(blocked);
  now = blocked.expiresAt;
  expect(await f.operator.list()).toMatchObject([{ status: "expired", version: 1 }]);
  const next = await f.operator.decide({ action: "refresh", id: blocked.id, version: 1 });
  expect(next).toMatchObject({ status: "blocked", version: 2, expiresAt: now + 15 * 60_000 });
});

it("closes and reopens a remainder without undoing, waking or approving anything", async () => {
  const f = deadEnd();
  const partial = await applyFour(f);
  const deny = { action: "deny", id: partial.id, version: 1 } as const;
  const closed = await f.operator.decide(deny);
  expect(closed).toEqual({ ...partial, closedAt: expect.any(Number) });
  expect(await f.operator.decide(deny)).toEqual(closed);
  expect(setupNextStep(closed)).toBe("none");
  expect(await f.operator.decide({ action: "refresh", id: partial.id, version: 1 })).toEqual(partial);
  expect(f.effects).toMatchObject({ applied: [f.applied], wakes: [caller].map(({ threadId }) => ({ threadId })) });
});

it("rejects an offered merge grant that this version does not offer", async () => {
  const plain = fixture();
  const request = await plain.requester.request(caller, project);
  await expect(plain.operator.decide(approve(request, ["pr_late", "auto_merge_low"]))).rejects.toThrow("Invalid setup grants");
  for (const chosen of [[], ["auto_merge_low"]] as FactorySetupGrant[][]) {
    const f = fixture();
    f.plan.optIns = [{ grant: "auto_merge_low", setting: "merge_authority", before: "observe", after: "auto_low" }];
    const offered = await f.requester.request(caller, project);
    await f.operator.decide(approve(offered, ["pr_late", "route_jev", ...chosen]));
    // Approving every required change is not merge authority. Only the offered choice is.
    expect(f.effects.applied).toEqual([["pr_late", "route_jev", ...chosen]]);
  }
});

const holds = fc.uniqueArray(fc.constantFrom(...semiAutoHolds), { maxLength: 3 });
const step = fc.oneof(
  { weight: 4, arbitrary: fc.constant({ kind: "refresh" as const }) },
  { weight: 2, arbitrary: holds.map((reasons) => ({ kind: "world" as const, reasons })) },
  { weight: 1, arbitrary: fc.constant({ kind: "close" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "stale" as const }) },
);

it("numbers a version only when the offer changed, and never drops applied readback", async () => {
  await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 14 }), async (steps) => {
    const f = deadEnd();
    let current: SetupProposal = await applyFour(f);
    let version = 1;
    let shown: readonly string[] = semiAutoHolds;
    let world = shown;
    for (const entry of steps) {
      if (entry.kind === "world") {
        f.plan.prerequisites = entry.reasons.map((reason) => ({ grant: "semi_auto" as const, reason }));
        world = entry.reasons;
      } else if (entry.kind === "refresh") {
        if (current.status === "pending") continue;
        // Reordered reasons say the same thing on a partial result. An open request binds its exact plan,
        // and a request closed before anything was approved is final, so reopening it numbers a new one.
        const same = current.status === "partial" ? isDeepStrictEqual([...world].sort(), [...shown].sort())
          : current.status === "blocked" && isDeepStrictEqual(world, shown);
        current = await f.operator.decide({ action: "refresh", id: current.id, version });
        if (!same) version++;
        expect(current.version).toBe(version);
        shown = world;
      } else if (entry.kind === "close") {
        const before = current;
        current = await f.operator.decide({ action: "deny", id: current.id, version });
        expect(current.version).toBe(before.version);
        expect(setupNextStep(current)).toBe("none");
        if (current.status === "denied" && current.closedAt === undefined) return;
      } else if (version > 1) {
        await expect(f.operator.decide({ action: "deny", id: current.id, version: version - 1 })).rejects.toThrow("version changed");
      }
      expect(f.effects.applied).toEqual([f.applied]);
      const kept = version === 1 ? current.outcome : current.applied;
      expect(kept?.readback.map(({ setting }) => setting)).toEqual(f.applied);
    }
  }), { numRuns: 60 });
});

it("asks for approval exactly when the operator can approve something or nothing is missing", async () => {
  await fc.assert(fc.asyncProperty(
    fc.subarray([...factorySetupGrants]), fc.subarray([...factorySetupGrants]), async (required, held) => {
      const f = fixture();
      f.ports.candidate = async () => agent;
      f.plan.requiredGrants = required;
      f.plan.changes = required.map((grant) => ({ grant, setting: grant, before: null, after: "on" }));
      f.plan.prerequisites = held.map((grant) => ({ grant, reason: "Missing " + grant }));
      const p = await f.requester.request(caller, project);
      const actionable = required.length ? required.some((grant) => !held.includes(grant)) : !held.length;
      expect(awaitsSetupApproval(p)).toBe(actionable);
      expect(setupNextStep(p)).toBe(actionable ? "approve" : "resolve_blockers");
      if (actionable) return;
      // A forged click cannot turn a request without an approval into one.
      for (const grants of [[], required]) await expect(f.operator.decide(approve(p, grants))).rejects.toThrow("unblocked");
      expect(f.effects).toMatchObject({ created: 0, applied: [] });
    },
  ));
});
