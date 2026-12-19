import fc from "fast-check";
import { expect, it } from "vitest";
import { fixture } from "./helpers/factory-recovery";
import { createFactoryLaunchRecovery } from "../factory-launch-recovery";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

it.each(["shared", "unknown", "repeat"] as const)("stops %s once without waking or retrying", async cause => {
  const f = fixture();
  f.set(cause);
  const original = await createFactoryLaunchRecovery(f.deps).handle(f.event);
  await createFactoryLaunchRecovery(f.deps).handle(f.event);
  expect(original?.counters.interventions).toBe(1);
  expect(f.effects).toEqual(["inspect", "report/held"]);
});

it("never infers push authority from permission to open a PR", async () => {
  const f = fixture();
  f.automation.repairAuthority = "ask";
  await createFactoryLaunchRecovery(f.deps).handle(f.event);
  expect(f.effects).toEqual(["report/held"]);
});

it("a lost retry acknowledgement and stale attempt survive restart without replaying the POST", async () => {
  const f = fixture();
  f.deps.ci.retry = async (_event, _run, _guard, dispatch) => { dispatch(); f.effects.push("sent"); throw new Error("lost ack"); };
  await createFactoryLaunchRecovery(f.deps).handle(f.event);
  const next = createFactoryLaunchRecovery(f.deps);
  f.deps.ci.observe = async () => "waiting";
  await next.handle(f.event);
  expect((await next.observe(f.event))?.phase).toBe("retry");
  f.deps.ci.observe = async () => "green";
  expect((await next.observe(f.event))?.phase).toBe("passed");
  expect(f.effects).toEqual(["inspect", "sent", "report/retry", "report/passed"]);
});

it("routes a regression to its owner and pushes one checked signed head under the original lease", async () => {
  const f = fixture();
  f.set("regression");
  const result = await createFactoryLaunchRecovery(f.deps).handle(f.event);
  expect(result?.counters.pushes).toBe(1);
  expect(f.effects).toEqual(["inspect", "repair/owner/strong", "verify/" + f.candidate,
    "push/" + f.event.pr.headSha + "/" + f.candidate, "report/published"]);
});

it.each(["base", "grant", "plan", "edits", "model", "check"])("holds a regression after %s changes", async kind => {
  const f = fixture();
  f.set("regression");
  if (kind === "model") f.automation.turnMaxUsd = undefined;
  f.deps.verify = async () => {
    if (kind === "base") f.event.canAdmit = async () => false;
    if (kind === "grant") f.automation.repairAuthority = "ask";
    if (kind === "plan") f.automation.planDigest = "next";
    if (kind === "edits") f.deps.check = async () => { throw new Error("dirty"); };
    if (kind === "check") throw new Error("lint");
  };
  const result = await createFactoryLaunchRecovery(f.deps).handle(f.event);
  expect(result?.phase).toBe("held");
  expect(f.effects.filter(e => e.startsWith("push"))).toEqual([]);
  if (kind === "model") expect(f.effects).toEqual(["inspect", "report/held"]);
});

it("a conflict wins over red CI and cannot skip the detached candidate gate", async () => {
  const f = fixture();
  f.event.pr.mergeState = "conflicting";
  await createFactoryLaunchRecovery(f.deps).handle(f.event);
  expect(f.effects).toEqual(["conflict", "verify/" + f.candidate, "report/published"]);
});

it("bounds externally visible work to one delivery across process races, revocations and reordered results", async () => {
  const clock = createSimulatedClock();
  try {
    await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), async (scheduler, regression, revoke) => {
      const f = fixture(scheduler);
      if (regression) f.set("regression");
      let revoked = false;
      const actors = [createFactoryLaunchRecovery(f.deps), createFactoryLaunchRecovery(f.deps)];
      const tasks = actors.map(async actor => {
        await scheduler.schedule(Promise.resolve(), "restart");
        await actor.handle({ ...f.event, canAdmit: async () => !revoked });
      });
      if (revoke) tasks.push(scheduler.schedule(Promise.resolve(), "revoke").then(() => { revoked = true; }));
      let done = false;
      const joined = Promise.all(tasks).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done && !scheduler.count());
      await joined;
      const actions = f.effects.filter(e => e === "retry" || e.startsWith("push/"));
      expect(actions.length).toBeLessThanOrEqual(1);
      expect(f.effects.filter(e => e === "inspect").length).toBeLessThanOrEqual(1);
      if (!revoke) expect(actions).toHaveLength(1);
      if (actions[0]?.startsWith("push")) expect(f.effects.slice(0, 3)).toEqual(["inspect", "repair/owner/strong", "verify/" + f.candidate]);
      if (!regression) {
        const results = actors.map(actor => actor.observe(f.event));
        await drainSchedulerUntil(scheduler, () => !scheduler.count());
        await Promise.all(results);
        expect(f.effects.filter(e => e === "report/held")).toHaveLength(1);
      }
    }), { numRuns: dstRunCount(12) });
  } finally {
    clock.restore();
  }
});

it("does not let an instance without the Factory lease consume the elected owner's head", async () => {
  const f = fixture();
  const peer = createFactoryLaunchRecovery({ ...f.deps, readAutomation: async () => undefined });
  await peer.handle(f.event);
  expect(peer.receipt(f.event.pr)).toBeUndefined();
  await createFactoryLaunchRecovery(f.deps).handle(f.event);
  expect(f.effects).toContain("retry");
});

it("rechecks the current grant after asynchronous stack and attachment reads", async () => {
  const f = fixture();
  f.deps.ci.retry = async (_event, _run, authorize) => {
    f.event.canAdmit = async () => { f.automation.paused = true; return true; };
    await authorize();
    f.effects.push("sent");
  };
  await createFactoryLaunchRecovery(f.deps).handle(f.event);
  expect(f.effects).not.toContain("sent");
});
