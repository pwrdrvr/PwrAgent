import fc from "fast-check";
import { expect, it } from "vitest";
import { createSetupProposalService } from "@pwragent/owner-core/setup-proposal-service";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import { agent, approve, caller, fixture, project } from "./helpers/setup-proposal-fixture";

it("rejects foreign identities, unlinked scope, grant insertion and changes after review", async () => {
  for (const change of ["instanceId", "head", "revision", "repositoryKey", "requiredGrants", "prerequisites", "agent", "origin"]) {
    const f = fixture();
    f.ports.candidate = async () => agent;
    await expect(f.requester.request(caller, "machine:*")).rejects.toThrow();
    const p = await f.requester.request(caller, project);
    await expect(f.requester.status({ ...caller, backend: "claude" }, p.id)).rejects.toThrow();
    await expect(f.operator.decide(approve(p, ["semi_auto"]))).rejects.toThrow();
    await expect(f.operator.decide(approve(p, ["pr_late", "pr_late"]))).rejects.toThrow();
    if (change === "agent") f.ports.inspect = async () => ({ ...agent, stamp: "replaced" });
    else if (change === "origin") f.ports.origin = () => undefined;
    else if (change === "requiredGrants") f.plan.requiredGrants.pop();
    else if (change === "prerequisites") f.plan.prerequisites.push({ grant: "pr_late", reason: "missing" });
    else Object.assign(f.plan, { [change]: "changed" });
    expect((await f.operator.decide(approve(p))).status, change).toBe("stale");
    expect(f.effects.applied).toEqual([]);
  }
});

it("does not accept a replay after the lease or identity changes during apply", async () => {
  const f = fixture();
  const p = await f.requester.request(caller, project);
  const apply = f.ports.apply;
  f.ports.apply = (...args) => {
    f.ports.inspect = async () => null;
    return apply(...args);
  };
  expect((await f.operator.decide(approve(p))).status).toBe("stale");
  expect(f.effects.applied).toEqual([]);
  f.ports.owner = () => ({ instanceId: "local", machineId: "other" });
  await expect(f.operator.decide(approve(p))).rejects.toThrow();
  expect(await f.operator.list()).toEqual([]);
});

it("requires a new version and review after expiry or interrupted application", async () => {
  const clock = createSimulatedClock();
  try {
    const f = fixture();
    const p = await f.requester.request(caller, project);
    clock.set(p.expiresAt);
    expect((await f.operator.decide(approve(p))).status).toBe("expired");
    const next = await f.operator.decide({ ...approve(p), action: "refresh" });
    await expect(f.operator.decide(approve(p))).rejects.toThrow();
    const row = f.ports.store.get(next.id)!;
    f.ports.store.write({ ...row, sequence: row.sequence + 1, applyingPid: 123, proposal: { ...next, status: "applying" } });
    const restarted = createSetupProposalService({ ...f.ports, alive: () => false });
    expect((await restarted.operator.list())[0].status).toBe("failed");
    expect((await restarted.operator.decide({ ...approve(next), action: "retry" })).status).toBe("pending");
    expect(f.effects.applied).toEqual([]);
    expect(f.effects.created).toBe(0);
  } finally {
    clock.restore();
  }
});

it("models one winning decision across reordered requests, approvals, denials and restarts", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(fc.boolean(), { minLength: 2, maxLength: 8 }), async (s, commands) => {
    const f = fixture();
    const { plan, create, candidate, inspect, resume } = f.ports;
    f.ports.plan = s.scheduleFunction(plan);
    f.ports.create = s.scheduleFunction(create);
    f.ports.candidate = s.scheduleFunction(candidate);
    f.ports.inspect = s.scheduleFunction(inspect);
    f.ports.resume = s.scheduleFunction(resume);
    const trace = async () => {
      const [p, other] = await Promise.all([f.requester.request(caller, project), f.requester.request(caller, project)]);
      expect(other.id).toBe(p.id);
      const order: boolean[] = [];
      await Promise.allSettled(commands.map(async yes => {
        await s.schedule(Promise.resolve(), "decision");
        order.push(yes);
        const owner = createSetupProposalService(f.ports);
        await owner.operator.decide(yes ? approve(p) : { id: p.id, version: p.version, action: "deny" });
      }));
      expect((await f.requester.status(caller, p.id)).status).toBe(order[0] ? "partial" : "denied");
      expect(f.effects.created).toBe(Number(order[0]));
      expect(f.effects.applied).toEqual(order[0] ? [["pr_late"]] : []);
      expect(f.effects.wakes).toEqual([{ backend: "codex", threadId: "ordinary" }]);
    };
    let done = false;
    const pending = trace().finally(() => { done = true; });
    void pending.catch(() => undefined);
    await drainSchedulerUntil(s, () => done);
    await pending;
  }), { numRuns: dstRunCount(20) });
});

it("replay cost stays independent of competing reads", async () => {
  for (const n of [8, 16, 32]) {
    const f = fixture();
    const p = await f.requester.request(caller, project);
    await f.operator.decide(approve(p));
    const plans = f.effects.plans;
    for (let i = 0; i < n; i++) await f.requester.request(caller, project);
    expect(f.effects.plans).toBe(plans);
    expect(f.effects.wakes).toHaveLength(1);
  }
});

it("rechecks stored grant identity immediately before a write, even if the sequence is unchanged", async () => {
  const f = fixture();
  const p = await f.requester.request(caller, project);
  const get = f.ports.store.get.bind(f.ports.store);
  const apply = f.ports.apply;
  f.ports.apply = (...args) => {
    f.ports.store.get = id => {
      const row = get(id);
      if (row) row.proposal.approvedGrants = ["route_jev"];
      return row;
    };
    return apply(...args);
  };
  expect((await f.operator.decide(approve(p))).status).toBe("stale");
  expect(f.effects.applied).toEqual([]);
});

it("never issues a grant for a superseded plan or a blocked item", async () => {
  const f = fixture();
  f.plan.prerequisites.push({ grant: "route_jev", reason: "missing" });
  const p = await f.requester.request(caller, project);
  expect(p.status).toBe("blocked");
  await expect(f.operator.decide(approve(p, ["route_jev"]))).rejects.toThrow();
  f.plan.head = "def";
  expect((await f.operator.decide(approve(p))).approvedGrants).toEqual([]);
  const next = await f.operator.decide({ ...approve(p), action: "refresh" });
  const partial = await f.operator.decide(approve(next, next.plan.requiredGrants));
  expect(partial.status).toBe("partial");
  expect(partial.approvedGrants).toEqual(["pr_late"]);
  expect(f.effects.applied).toEqual([["pr_late"]]);
});

it("keeps a denied decision terminal when the origin cannot accept its wakeup", async () => {
  const f = fixture();
  f.ports.resume = async () => { throw new Error("offline"); };
  const p = await f.requester.request(caller, project);
  const denied = await f.operator.decide({ id: p.id, version: p.version, action: "deny", reason: "No changes" });
  expect(denied.reason).toBe("No changes");
  expect(denied.deliveryFailed).toBe(true);
  expect(await f.operator.decide(approve(p))).toEqual(denied);
  expect(f.effects.applied).toEqual([]);
  expect(f.effects.created).toBe(0);
});

it("can dismiss a failed receipt without retrying or enqueueing a duplicate wake", async () => {
  const f = fixture();
  f.ports.apply = async () => { throw new Error("unknown outcome"); };
  const p = await f.requester.request(caller, project);
  const failed = await f.operator.decide(approve(p));
  expect(failed.status).toBe("failed");
  const dismissed = await f.operator.decide({ id: p.id, version: p.version, action: "deny" });
  expect(dismissed).toMatchObject({ status: "denied", dismissedFrom: "failed", reason: failed.reason });
  expect(await f.operator.decide(approve(p))).toEqual(dismissed);
  expect(f.effects.wakes).toHaveLength(1);
});

it("recovers an abandoned save without treating a live PID as an active application", async () => {
  const f = fixture();
  const first = await f.requester.request(caller, project);
  const write = f.ports.store.write.bind(f.ports.store);
  f.ports.store.write = (row, report) => {
    if (report) throw new Error("receipt commit failed");
    return write(row, report);
  };
  await expect(f.operator.decide(approve(first))).rejects.toThrow("receipt commit failed");
  f.ports.store.write = write;
  expect((await f.operator.list())[0]).toMatchObject({ status: "failed" });
  expect((await f.operator.decide(approve(first))).status).toBe("failed");
  expect(f.effects.applied).toEqual([["pr_late"]]);
  expect(f.effects.wakes).toHaveLength(1);
});

it("fences a suspended application when a new lease takes over the same profile", async () => {
  const f = fixture();
  let leaseId = "one";
  f.ports.owner = () => ({ machineId: "machine", instanceId: "local", leaseId });
  const p = await f.requester.request(caller, project);
  const resume = Promise.withResolvers<void>();
  const saving = Promise.withResolvers<void>();
  const apply = f.ports.apply;
  f.ports.apply = async (...args) => {
    saving.resolve();
    await resume.promise;
    return apply(...args);
  };
  const result = f.operator.decide(approve(p)).catch(() => undefined);
  await saving.promise;
  expect((await f.operator.list())[0].status).toBe("applying");
  leaseId = "two";
  const successor = createSetupProposalService(f.ports);
  const projected = await successor.operator.list();
  resume.resolve();
  await result;
  expect(projected[0].status).toBe("failed");
  expect(f.effects.applied).toEqual([]);
  expect(f.effects.wakes).toHaveLength(1);
});
