import fc from "fast-check";
import { expect, it } from "vitest";
import { DesktopFederationRuntime } from "../federation/federation-runtime";
import { createSimulatedClock, drainSchedulerUntil, dstRunCount } from "./helpers/dst-kit";

const server = { serverId: "42:first", command: "node", port: 4000 };

function fixture(schedule: <T>(value: T) => Promise<T>) {
  const runtime = new DesktopFederationRuntime();
  let running = true;
  let scans = 0;
  const sessionSignal = new AbortController().signal;
  const native = {
    peer: "owner", sessionSignal,
    read({ tag }: { tag: string }) {
      if (tag === "tcp.services") return schedule({ declarations: [], items: [] });
      if (tag !== "tcp.servers") throw new Error(tag);
      scans++;
      return schedule({ servers: running ? [server] : [] });
    },
    async command({ tag }: { tag: string }) {
      if (tag !== "tcp.stopServer") throw new Error(tag);
      await schedule(null);
      running = false;
      return { tag, outcome: "completed" };
    },
  };
  Object.assign(runtime, {
    localInstanceId: "viewer",
    application: { client: () => native, serviceRouteActive: () => true },
    visiblePeers: () => [{ id: "owner", status: "connected" }],
    viewerCapabilitiesFor: () => ["service_forward_v1", "service_forward_v2"],
  });
  const action = (id: number, action: "watch" | "stop_server" | "leave" = "watch") =>
    runtime.threadServiceAction(id, {
      action, viewId: String(id), instanceId: "owner", backend: "codex", threadId: "t",
      discover: true, serverId: server.serverId, port: server.port,
    });
  return { action, scans: () => scans };
}

it("invalidates a second viewer's cached process after the first viewer stops it", async () => {
  const { action } = fixture(async value => value);
  await action(1);
  expect((await action(2)).servers).toEqual([server]);
  await action(1, "stop_server");
  expect((await action(2)).servers).toEqual([]);
});

it("shares one native process scan across simultaneous windows and repeated polls", async () => {
  const { action, scans } = fixture(async value => value);
  await Promise.all(Array.from({ length: 12 }, (_, i) => action(i % 4)));
  expect(scans()).toBe(1);
});

it("expires a process observation when wall time rolls back", async () => {
  const clock = createSimulatedClock();
  try {
    const { action, scans } = fixture(async value => value);
    await action(1);
    clock.jump(-60_000);
    await action(1);
    expect(scans()).toBe(2);
  } finally {
    clock.restore();
  }
});

it("keeps the surviving view current across scheduled list, leave and stop completions", async () => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.integer({ min: 2, max: 8 }), fc.boolean(),
    async (scheduler, windows, leave) => {
      const { action, scans } = fixture(value => scheduler.schedule(Promise.resolve(value)));
      const polls = Array.from({ length: windows }, (_, id) => action(id));
      const stopped = action(0, "stop_server");
      if (leave) await action(1, "leave");
      let done = false;
      const pending = Promise.all([...polls, stopped]).finally(() => { done = true; });
      await drainSchedulerUntil(scheduler, () => done);
      const replies = await pending;
      if (leave) expect(replies[1]?.cancelled).toBe(true);
      expect(replies.at(-1)?.servers).toEqual([]);
      const fresh = action(windows - 1);
      await drainSchedulerUntil(scheduler, () => scheduler.count() === 0);
      expect((await fresh).servers).toEqual([]);
      expect(scans()).toBe(2);
    }), { numRuns: dstRunCount(5) });
});
