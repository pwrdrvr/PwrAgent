import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3ConnectVersion, Pwf3ProfileId } from "@pwragent/shared/contracts/pwf3";
import { ConnectStartAdmissions, PhoneStartRefused } from "../federation/connect-start-admission";

const request = { device: "device-" + "a".repeat(43), source: "card", gateway: "home", destination: "work", operation: "id" };
const session = (peer: string, localId: string) => ({
  peer, localId, signal: new AbortController().signal, profiles: new Map([[Pwf3ProfileId.CONNECT, Pwf3ConnectVersion.admission]]),
}) as unknown as Session;

it("a different device, operation, source, destination, gateway, token or session cannot consume a pending start", () => {
  const gateway = new ConnectStartAdmissions();
  const link = session("work", "home");
  const issued = gateway.issue(request, link, () => {});
  const { ref } = issued.start;
  try {
    for (const key of Object.keys(ref)) {
      expect(gateway.accept(link, { ...ref, [key]: "other" }), key).toBe(false);
    }
    expect(gateway.accept(session("work", "home"), ref)).toBe(false);
    expect(gateway.accept(link, ref)).toBe(true);
    expect(gateway.accept(link, ref)).toBe(false);
  } finally {
    issued.close();
  }
});

it.each([true, false])("binds the exact access level to the one-use admission (full=%s)", full => {
  const gateway = new ConnectStartAdmissions();
  const link = session("work", "home");
  const issued = gateway.issue({ ...request, source: request.gateway }, link, () => {}, full);
  const { ref, mode } = issued.start;
  try {
    expect(mode).toBe(full ? "full-access" : "default");
    const changed = { ...ref, token: full ? ref.token.slice(5) : "full:" + ref.token };
    expect(gateway.accept(link, changed)).toBe(false);
    expect(gateway.accept(link, ref)).toBe(true);
    expect(gateway.accept(link, ref)).toBe(false);
  } finally {
    issued.close();
  }
});

it("requires both grants at admission and the same link after a deferred gateway answer", async () => {
  for (const change of ["none", "grant", "route", "cancel", "lost", "phone", "closed"] as const) {
    const gateway = new ConnectStartAdmissions(), owner = new ConnectStartAdmissions();
    const peer = session("work", "home");
    let authorized = true;
    const issued = gateway.issue(request, peer, () => { if (!authorized) throw new Error("revoked"); });
    let active = session("home", "work");
    const reply = Promise.withResolvers<boolean>();
    let calls = 0;
    owner.owner = { session: () => active, grant: () => authorized, ask: () => { calls++; return reply.promise; } };
    const abort = new AbortController();
    const start = owner.bind(issued.start.ref, request.source, () => abort.signal.throwIfAborted());
    try {
      const admission = start.admit();
      if (change === "phone") authorized = false;
      if (change === "closed") issued.close();
      const accepted = gateway.accept(peer, issued.start.ref);
      if (change === "grant") authorized = false;
      if (change === "route") active = session("home", "work");
      if (change === "cancel") abort.abort();
      if (change === "lost") reply.reject(new Error("no reply"));
      else reply.resolve(accepted);
      if (change === "none") await expect(admission).resolves.toBeUndefined();
      else await expect(admission, change).rejects.toBeInstanceOf(PhoneStartRefused);
      expect(calls).toBe(1);
      expect(gateway.accept(peer, issued.start.ref)).toBe(false);
    } finally {
      issued.close();
    }
  }
});

it("expires abandoned starts and checks only the selected operation at capacity", () => {
  vi.useFakeTimers();
  try {
    for (const size of [16, 32, 64]) {
      const gateway = new ConnectStartAdmissions();
      const link = session("work", "home");
      let checks = 0;
      const open = Array.from({ length: size }, (_, i) =>
        gateway.issue({ ...request, source: request.gateway, operation: String(i) }, link, () => { checks++; }, i % 2 === 1));
      if (size === 64) expect(() => gateway.issue(request, link, () => {})).toThrow(PhoneStartRefused);
      for (const { start } of open.slice(1)) {
        expect(gateway.accept(link, start.ref)).toBe(true);
        expect(gateway.accept(link, start.ref)).toBe(false);
      }
      vi.advanceTimersByTime(120_000);
      expect(gateway.accept(link, open[0]!.start.ref)).toBe(false);
      expect(checks).toBe(size - 1);
      for (const guard of open) guard.close();
      expect(vi.getTimerCount()).toBe(0);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("admits exactly one delivered reverse answer while phone and owner authority overlap", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(),
    async (scheduler, revoke, cancel, lose, duplicate, full) => {
      const gateway = new ConnectStartAdmissions(), owner = new ConnectStartAdmissions();
      const link = session("work", "home"), destination = session("home", "work");
      let live = true, allowed = true, spent = false;
      let checks = 0, replies = 0, effects = 0;
      const actual: boolean[] = [], expected: boolean[] = [];
      const issued = gateway.issue({ ...request, source: request.gateway }, link, () => {
        checks++;
        if (!live) throw new Error("phone retired");
      }, full);
      owner.owner = {
        session: () => destination, grant: () => allowed,
        async ask() {
          await scheduler.schedule(Promise.resolve(), "request");
          const accepted = gateway.accept(link, issued.start.ref);
          actual.push(accepted);
          expected.push(!spent && live);
          spent = true;
          await scheduler.schedule(Promise.resolve(), "answer");
          if (lose) throw new Error("lost");
          if (accepted && allowed) replies++;
          return accepted;
        },
      };
      try {
        const start = owner.bind(issued.start.ref, request.gateway, () => {});
        expect(start.mode).toBe(full ? "full-access" : "default");
        const run = () => start.admit().then(() => { effects++; }, error => expect(error).toBeInstanceOf(PhoneStartRefused));
        const jobs = [run()];
        if (duplicate) jobs.push(run());
        if (revoke) jobs.push(scheduler.schedule(Promise.resolve(), "owner revoke").then(() => { allowed = false; }));
        if (cancel) jobs.push(scheduler.schedule(Promise.resolve(), "phone disconnect").then(() => { live = false; }));
        let done = false;
        const all = Promise.all(jobs).finally(() => { done = true; });
        await drainSchedulerUntil(scheduler, () => done);
        await all;
        expect(actual).toEqual(expected);
        expect({ checks, effects }).toEqual({ checks: 1, effects: replies });
        expect(effects).toBeLessThanOrEqual(1);
      } finally {
        issued.close();
      }
    }), { numRuns: dstRunCount(8) });
});
