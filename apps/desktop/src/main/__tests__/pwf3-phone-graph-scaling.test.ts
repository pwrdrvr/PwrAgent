import fc from "fast-check";
import { expect, it, onTestFinished, vi } from "vitest";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3FrameType } from "@pwragent/shared/contracts/pwf3";
import { fields, readHistory, transcriptItems, tuple } from "../../../../../packages/federation/relay/viewer";
import { thread } from "./helpers/connect-topology";
import { phoneGraph } from "./helpers/phone-graph";

vi.mock("../app-server/backend-registry", () => ({ getDesktopBackendRegistry: () => ({}) }));
vi.mock("../storage/desktop-overlay-store", () => ({ getDesktopOverlayStore: () => ({}) }));
vi.mock("../app-server/navigation-query-source", () => ({
  loadLocalNavigationQueryIndex: async () => ({ directories: [], threads: [{
    id: "same", source: "codex", title: "Controlled owner", linkedDirectories: [], inbox: { inInbox: false },
  }] }),
}));

// Local n/2n/4n probes vary owners and bursts independently, then together.
// CI keeps the smallest combined case, with deterministic byte/work limits.
const dimensions = process.env.PWR_PHONE_SCALING === "1"
  ? [[2, 2], [4, 2], [8, 2], [2, 4], [2, 8], [4, 4], [8, 8]]
  : [[2, 2]];

it.each(dimensions)("shipping phone traffic stays bounded with %i owners and %i update bursts", async (owners, bursts) => {
  // This fixed measurement advances the actual 300 ms owner coalescing timer.
  // The generated admission/oracle model does not use fake timers.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  onTestFinished(() => { vi.useRealTimers(); });
  const g = await phoneGraph(fc.schedulerFor(Array.from({ length: 10000 }, (_, n) => n + 1)), owners);
  const selected = g.owners[0]!;
  const dashboard = await g.settle(g.phone.viewer.read("collection.read", tuple(1, tuple("gateway", "summary"), undefined, 50)));
  expect(dashboard.get(6)).toHaveLength(owners + 1);
  const cold = g.laneBytes("phone");
  await g.settle(readHistory(g.phone.viewer, { ...thread, remote: selected.id }));
  let subscription = await g.subscribed(g.phone, selected.id);
  const start = g.laneBytes("phone");
  const wireStart = { ...g.phone.wire.bytes };
  const readsStart = g.reads.get(selected.id) ?? 0;
  for (let round = 0; round < bursts; round++) {
    const changes = g.phone.changed.mock.calls.length;
    selected.state.text = "selected update " + round;
    selected.state.changed();
    for (const unrelated of g.owners.slice(1)) {
      unrelated.state.text = "UNREQUESTED-" + unrelated.id + "-" + round;
      unrelated.state.changed();
    }
    g.clock.advance(300);
    await g.settle(vi.advanceTimersByTimeAsync(300));
    await g.until(() => g.phone.changed.mock.calls.length > changes);
    expect(g.phone.changed.mock.calls.slice(changes)).toEqual([[true]]);
    const page = await g.settle(readHistory(g.phone.viewer, { ...thread, remote: selected.id }));
    expect(transcriptItems(page.get(1)).map(row => row.get(3))).toEqual([selected.state.text]);
    subscription = await g.subscribed(g.phone, selected.id, subscription);
  }
  // Retire and drain the last subscription, so teardown is inside the budget.
  g.phone.close();
  await g.drained();
  expect(g.bindings()).toEqual({ feeds: 0, relays: 0, pending: 0 });
  const update = g.laneBytes("phone").map((bytes, lane) => bytes - start[lane]!);
  const wire = { up: g.phone.wire.bytes.up - wireStart.up, down: g.phone.wire.bytes.down - wireStart.down };
  const providerReads = (g.reads.get(selected.id) ?? 0) - readsStart;
  expect(providerReads).toBe(bursts);
  expect([...g.reads].filter(([id]) => id !== selected.id)).toEqual([]);
  expect(cold[1]).toBeLessThanOrEqual(700 * (owners + 1));
  expect(cold[0]).toBeLessThanOrEqual(128);
  expect(cold.slice(2)).toEqual([0, 0, 0]);
  expect(update[0]).toBeLessThanOrEqual(128 * bursts);
  expect(update[1]).toBeLessThanOrEqual(512 * bursts);
  expect(update[2]).toBeLessThanOrEqual(512 * bursts);
  expect(update[2]).toBeGreaterThan(0);
  expect(update[3]).toBe(0);
  expect(update[4]).toBe(0);
  expect(wire.up + wire.down).toBeLessThanOrEqual(1800 * bursts);
  expect(g.frames.some(({ source, frame }) => source === "phone"
    && Buffer.from(frame.payload).includes(Buffer.from("UNREQUESTED-")))).toBe(false);
  expect(g.traffic.filter(row => row.source === "phone" && row.direction === "received"
    && row.lane === 1 && row.type === Pwf3FrameType.Control.PEER_DIR_DELTA)).toEqual([]);
  if (process.env.PWR_PHONE_SCALING === "1") process.stdout.write(JSON.stringify({ owners, bursts, cold, update, wire, providerReads }) + "\n");
  expect(g.listeners(g.phone)).toEqual([0, 0, 0, 0]);
});

// Use the older negotiated transcript shape as well as the windowed cases
// in pwf3-phone-window. Neither path needs an owner socket on the phone.
it.each(dimensions)("keeps one gateway during %i owners and %i A–B–A cycles", async (owners, cycles) => {
  const g = await phoneGraph(fc.schedulerFor(Array.from({ length: 10000 }, (_, n) => n + 1)), owners);
  const { viewer, wire } = g.phone;
  const { SUB_OPEN, SUB_CLOSE, SUB_ACK } = Pwf3FrameType.EventStream;
  const summary = await g.settle(viewer.read("collection.read", tuple(1, tuple("gateway", "summary"), undefined, 50)));
  let ready = 0;
  viewer.followDashboard(fields(summary.get(3)), { ready() { ready++; }, batch() {}, reset: () => { ready = -1; } });
  await g.until(() => ready === 1);
  const start = { ...wire.bytes };
  let prior = 0;
  const changed = vi.fn();
  for (let n = 0; n < cycles; n++) {
    for (const choice of [0, 1, 0]) {
      const selected = g.owners[choice]!;
      selected.state.text = String(n).repeat(cycles * 1024) + "/" + selected.id;
      const controller = new AbortController();
      viewer.focusThread(controller.signal, changed, changed);
      const page = await g.settle(readHistory(viewer, { ...thread, remote: selected.id }));
      expect(transcriptItems(page.get(1)).map(item => item.get(3))).toEqual([selected.state.text]);
      prior = await g.subscribed(g.phone, selected.id, prior);
      controller.abort();
    }
  }
  // The last abort can still be encrypting its close when the simulated
  // wire goes idle. Observe that subscription at the gateway before
  // inspecting either leg. Earlier swaps must still race their close.
  await g.until(() => wire.received.some(frame => frame.lane === 3 && frame.frameType === SUB_CLOSE
    && Number(body(frame.payload).get(1)) === prior));
  await g.drained();
  await g.until(() => g.links.every(hop => hop.client.idle && hop.server.idle));
  expect(g.phones).toHaveLength(1);
  expect(ready).toBe(1);
  expect(changed).not.toHaveBeenCalled();
  const opened = wire.received.filter(frame => frame.lane === 3 && frame.frameType === SUB_OPEN);
  const dashboard = opened.filter(frame => body(frame.payload).get(2) === "dashboard");
  expect(dashboard).toHaveLength(1);
  const calls = cycles * 3;
  expect(opened).toHaveLength(calls + 1);
  expect(wire.received.filter(frame => frame.lane === 3 && frame.frameType === SUB_CLOSE)).toHaveLength(calls);
  const active = new Set<number>();
  for (const frame of wire.received) {
    if (frame.lane !== 3) continue;
    const id = Number(body(frame.payload).get(1));
    if (frame.frameType === SUB_OPEN) active.add(id);
    if (frame.frameType === SUB_CLOSE) active.delete(id);
    expect(active.size).toBeLessThanOrEqual(2);
  }
  expect([...active]).toEqual([body(dashboard[0]!.payload).get(1)]);
  const lane = g.traffic.filter(item => item.source !== "phone" && item.direction === "received" && item.lane === 3);
  expect(lane.filter(item => item.type === SUB_OPEN)).toHaveLength(calls);
  expect(lane.filter(item => item.type === SUB_CLOSE)).toHaveLength(calls);
  expect(lane.every(item => item.source === g.owners[0]!.id || item.source === g.owners[1]!.id)).toBe(true);
  expect([...g.reads.values()]).toEqual([cycles * 2, cycles]);
  const byTopic = { dashboard: 0, thread: 0 };
  for (const { frame, delivered } of wire.records) {
    if (!delivered || frame.lane !== 3) continue;
    expect(frame.frameType).toBe(SUB_ACK);
    const kind = body(frame.payload).get(1) === body(dashboard[0]!.payload).get(1) ? "dashboard" : "thread";
    byTopic[kind] += frame.payload.byteLength;
  }
  expect(byTopic.dashboard).toBeGreaterThan(0);
  expect(byTopic.dashboard).toBeLessThanOrEqual(64);
  expect(byTopic.thread).toBeLessThanOrEqual(calls * 64);
  const bytes = wire.bytes.down - start.down + wire.bytes.up - start.up;
  expect(bytes).toBeLessThanOrEqual(calls * (cycles * 1024 + 1500));
  viewer.closeDashboard();
  g.phone.close();
  await g.drained();
  expect(g.bindings()).toEqual({ feeds: 0, relays: 0, pending: 0 });
  if (process.env.PWR_PHONE_SCALING === "1") process.stdout.write(JSON.stringify({ owners, calls, byTopic, bytes }) + "\n");
});
