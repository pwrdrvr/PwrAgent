import fc from "fast-check";
import { expect, it, onTestFinished, vi } from "vitest";
import { Pwf3FrameType } from "@pwragent/shared/contracts/pwf3";
import { readHistory, transcriptItems, tuple } from "../../../../../packages/federation/relay/viewer";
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
