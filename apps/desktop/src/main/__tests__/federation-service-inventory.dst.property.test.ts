import fc from "fast-check";
import { expect, it, vi } from "vitest";
import type { ServiceThread } from "@pwragent/shared/contracts/federation-services";
import { FederationServices } from "../federation/federation-services";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const thread = { backend: "codex", threadId: "a" } as const;
const declaration = { name: "preview", port: 8000, protocol: "http", ttlSeconds: 60 } as const;

function inventory(threadExists: (key: ServiceThread) => Promise<boolean>, now = Date.now) {
  let tick!: () => Promise<void>;
  const services = new FederationServices({
    instanceId: "owner", allowForwarding: () => true, threadExists, now,
    scheduleReap(run) {
      tick = run;
      return () => { tick = async () => {}; };
    },
  });
  return { services, tick };
}

it.each(["list", "sweep"])("keeps a fresh advertisement when an older %s reports the thread absent", async operation => {
  let exists = async () => true;
  const { services, tick } = inventory(() => exists());
  try {
    await services.advertise(thread, declaration);
    const delayed = Promise.withResolvers<boolean>();
    exists = () => delayed.promise;
    const pending = operation === "sweep" ? tick() : services.list(thread);
    exists = async () => true;
    const fresh = await services.advertise(thread, { ...declaration, name: "fresh" });
    const lease = await services.lease("viewer", thread, fresh.serviceId);
    delayed.resolve(false);
    const result = await pending;
    if (operation === "list") expect(result).toEqual([fresh]);
    expect(await services.list(thread)).toEqual([fresh]);
    expect(services.ownsLease("viewer", lease.leaseId, fresh.serviceId, fresh.port)).toBe(true);
  } finally {
    services.dispose();
  }
});

it.each([true, false])("revalidates a protocol replacement during a delayed positive poll (present %s)", async present => {
  const exists = vi.fn(async () => true);
  const { services } = inventory(exists);
  try {
    await services.advertise(thread, declaration);
    const delayed = Promise.withResolvers<boolean>();
    exists.mockReturnValueOnce(delayed.promise);
    const poll = services.list(thread);
    const replacement = await services.advertise(thread, { ...declaration, protocol: "https" });
    const lease = await services.lease("viewer", thread, replacement.serviceId);

    exists.mockClear().mockResolvedValue(present);
    delayed.resolve(true);
    expect(await poll).toEqual(present ? [replacement] : []);
    expect(exists).toHaveBeenCalledExactlyOnceWith(thread);
    expect(services.ownsLease("viewer", lease.leaseId, replacement.serviceId, replacement.port)).toBe(present);
  } finally {
    services.dispose();
  }
});

it("does not issue a lease when removal runs between lookup and grant", async () => {
  const { services } = inventory(async () => true);
  try {
    const { serviceId } = await services.advertise(thread, declaration);
    const list = services.list.bind(services);
    vi.spyOn(services, "list").mockImplementationOnce(async (...args) => {
      const snapshot = await list(...args);
      services.remove(thread, serviceId);
      return snapshot;
    });
    await expect(services.lease("viewer", thread, serviceId)).rejects.toThrow("no longer advertised");
    expect(services.leaseHolders(serviceId)).toEqual([]);
  } finally {
    services.dispose();
  }
});

it("drops an inventory read that is still checking membership at disposal", async () => {
  const { services } = inventory(async () => true);
  await services.advertise(thread, declaration);
  const pending = services.list(thread);
  services.dispose();
  expect(await pending).toEqual([]);
});

it("keeps checking later threads when a membership provider fails", async () => {
  let available = true;
  const { services, tick } = inventory(async key => {
    if (!available && key.threadId === "a") throw new Error("unavailable");
    return available;
  });
  try {
    const first = await services.advertise(thread, declaration);
    const other = { ...thread, threadId: "b" };
    await services.advertise(other, declaration);
    available = false;
    await tick();
    available = true;
    expect(await services.list(thread)).toEqual([first]);
    expect(await services.list(other)).toEqual([]);
  } finally {
    services.dispose();
  }
});

it("preserves newer advertisements across scheduled membership answers and clock changes", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), fc.integer({ min: -1000, max: 60000 }),
    async (scheduler, sweep, reusePort, delta) => {
      const clock = createSimulatedClock();
      let probe = async () => true;
      const { services, tick } = inventory(() => probe(), clock.now);
      try {
        await services.advertise(thread, declaration);
        probe = () => scheduler.schedule(Promise.resolve(false), "absent");
        const pending = sweep ? tick() : services.list(thread);
        if (delta < 0) clock.jump(delta);
        else clock.advance(delta);
        probe = () => scheduler.schedule(Promise.resolve(true), "restored");
        const fresh = services.advertise(thread, { ...declaration, name: "fresh", port: reusePort ? 8000 : 8001 });
        let done = false;
        const result = Promise.all([pending, fresh]).finally(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        const [, advertised] = await result;
        probe = async () => true;
        expect(await services.list(thread)).toEqual([advertised]);
      } finally {
        services.dispose();
        clock.restore();
      }
    }), { numRuns: dstRunCount(20) });
});

it.each([8, 16, 32])("bounds declaration visits for targeted leases and a full sweep of %i absent threads", async count => {
  let present = true;
  const { services, tick } = inventory(async () => present);
  try {
    let visits = 0;
    const targets = [];
    // Membership RPC counts alone miss scans inside the owner. Count reads on
    // the stored records, leaving the public copies used as inputs untouched.
    for (let i = 0; i < count; i++) {
      const target = await services.advertise({ ...thread, threadId: String(i) }, declaration);
      targets.push(target);
      const record = services["services"].get(target.serviceId)!;
      const { backend, expiresAt } = record;
      Object.defineProperties(record, {
        backend: { get() { visits++; return backend; } },
        expiresAt: { get() { visits++; return expiresAt; } },
      });
    }
    visits = 0;
    for (const target of targets) {
      const { leaseId } = await services.lease("viewer", target, target.serviceId);
      services.release("viewer", leaseId);
    }
    expect.soft(visits).toBeLessThanOrEqual(12 * count);
    visits = 0;
    present = false;
    await tick();
    expect(visits).toBeLessThanOrEqual(10 * count);
    expect(services["services"].size).toBe(0);
  } finally {
    services.dispose();
  }
});
