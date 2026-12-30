import { setImmediate } from "node:timers/promises";
import { expect, it, onTestFinished, vi } from "vitest";
import { ViewerInterests } from "@pwragent/federation/pwf3-client/interests";
import { ViewerHistory } from "@pwragent/federation/pwf3-client/history";
import { fields, tuple } from "../../../../../packages/federation/relay/viewer";
import { OwnerTailIndex } from "@pwragent/owner-core/history-tail-index";
import { OwnerHistoryTail, replayTail, type TailRequest } from "@pwragent/owner-core/history-tail";
import type { NavigationQueryIndex } from "@pwragent/owner-core/navigation-query-projection";
import type { AppServerThreadEntry } from "@pwragent/shared/contracts/normalized-app-server";
import type { AgentEvent } from "@pwragent/shared/contracts/agent";
import { Pwf3CoreFeature as Feature, Pwf3FrameType, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { decodeValue, encodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { windowReply, windowRequest, type WindowReply } from "@pwragent/shared/contracts/pwf3-history-window";
import { ConnectFeed, ConnectReaders } from "../federation/connect-feed";
import { ConnectLive } from "../federation/connect-live";
import { historyTraffic, recordHistoryCost } from "./helpers/pwf3-history-cost";
import { connectPhone } from "./helpers/connect-phone";
import { gatewayId, link, ownerIds, thread, topology } from "./helpers/connect-topology";

// The desktop dashboard also reads the provider inventory through a
// separate global adapter. Keep it local to this encrypted graph.
vi.mock("../app-server/navigation-query-source", () => ({
  loadLocalNavigationQueryIndex: async () => ({ directories: [], threads: [{
    id: thread.id, source: thread.backend, title: "History", linkedDirectories: [], inbox: { inInbox: false },
  }] }),
}));

const size = 16384;
const target = { backend: thread.backend, threadId: thread.id };
const message = (n: number, text = String(n).padStart(size, "x")): AppServerThreadEntry => ({
  type: "message", id: "m" + n, role: "assistant", text, turn: { id: "a", status: "in_progress" },
});
const bytes = (reply: WindowReply) => reply.entries.reduce((sum, row) =>
  sum + (row.type === "message" ? Buffer.byteLength(row.body ?? "") : 0), 0);

async function graph(routed: boolean, version = 16, olderOwner = false, ids?: readonly string[]) {
  const remote = routed ? ownerIds[0] : undefined;
  const rows: AppServerThreadEntry[] = [];
  let stalled: Promise<void> | undefined;
  const physical = vi.fn(async (request: TailRequest) => {
    await stalled;
    return replayTail(request, rows);
  });
  // A case that reads several threads lists them on every computer.
  const listing = { open: true };
  const index = ids && (async () => ({ directories: [], threads: listing.open ? ids.map(id => ({
    id, source: thread.backend, title: id, linkedDirectories: [], inbox: { inInbox: false },
  })) : [] }) as unknown as NavigationQueryIndex);
  const windows = new OwnerTailIndex(new OwnerHistoryTail({ readHistoryTail: physical }));
  const full = vi.fn(async () => { throw Error("Unexpected whole replay"); });
  let publish: (event: AgentEvent) => void = () => {};
  const active = vi.fn((): string | undefined => "a");
  const live = new ConnectLive(listener => { publish = listener; return () => {}; }, Date.now, active);
  const watchers = vi.spyOn(live, "follow");
  const topologyGraph = await topology(gatewayId, [ownerIds[0]], id => ({
    windows: olderOwner && id === remote ? undefined : windows, ...(id === (remote ?? gatewayId) && { live }), read: full,
    ...(index && { index }),
  }));
  const { gateway, owners, reads } = topologyGraph;
  const owner = owners[0]!;
  gateway.grants.set(owner.id, 7);
  owner.grants.set(gateway.id, 7);
  const hop = await link(gateway, owner, version);
  const traffic = historyTraffic();
  const phone = await connectPhone(gateway, reads, 15n, undefined, true, undefined, traffic);
  const links = routed ? [traffic, hop.traffic] : [traffic];
  let calls = 0, returned = 0;
  function watchSubscriptions() {
    const receive = ViewerInterests.prototype.receive;
    let ack = Promise.withResolvers<void>();
    let received = 0;
    const events = vi.spyOn(ViewerInterests.prototype, "receive").mockImplementation(function (
      this: ViewerInterests, ...args
    ) {
      const result = receive.apply(this, args);
      if (args[1] === Pwf3FrameType.EventStream.SUB_ACK) {
        received++;
        ack.resolve();
      }
      return result;
    });
    onTestFinished(() => { events.mockRestore(); });
    // readWindow resolves before WebCrypto sends the subscription. Wait for
    // the phone to receive the ACK before sampling or cancelling the view.
    return async (opens: number) => {
      await ack.promise;
      expect(received).toBe(opens);
      ack = Promise.withResolvers<void>();
    };
  }
  const finishRead = () => {
    for (const meter of links) meter.finishRead();
  };
  const reset = () => {
    for (const meter of links) meter.reset();
    calls = physical.mock.calls.length;
    returned = 0;
  };
  // Count decoded reply bodies before the viewer verifies and joins cached text.
  const measure = () => {
    const read = phone.viewer.read.bind(phone.viewer);
    vi.spyOn(phone.viewer, "read").mockImplementation(async (...args) => {
      const reply = await read(...args);
      if (args[0] === "thread.window") returned += bytes(decodeValue(windowReply, reply));
      return reply;
    });
    reset();
    return watchSubscriptions();
  };
  const report = (stage: string) => recordHistoryCost(routed ? "phone routed" : "phone direct",
    stage, { body: returned, calls: physical.mock.calls.length - calls }, links);
  onTestFinished(() => { phone.close(); hop.close(); });
  const cache = new ViewerHistory();
  const open = (before?: string, id = thread.id) => phone.viewer.readWindow(cache, { ...thread, id, remote }, before,
    () => remote ? 7 : 15);
  const emit = (method: string, params: object) => {
    publish({ backend: "codex", notification: { method, params: { threadId: thread.id, turnId: "a", ...params } } } as AgentEvent);
  };
  // Deliver exactly the coalesced refresh from the local or delegated
  // owner while the provider answer is still outstanding.
  const invalidate = () => {
    const changed = new Set([JSON.stringify([thread.backend, thread.id])]);
    if (!routed) return reads.invalidate(changed);
    const sink = watchers.mock.calls.find(([reader]) => reader instanceof ConnectReaders)?.[0];
    if (!(sink instanceof ConnectReaders)) throw new Error("missing delegated owner reader");
    sink.invalidate(changed);
  };
  return { ...topologyGraph, measure, reset, report, finishRead, phone, remote, owner, hop, open, emit, cache, full, rows, live, physical, active, invalidate, listing,
    interested: (id = thread.id) => watchers.mock.calls.some(([sink]) => sink.interested(JSON.stringify([thread.backend, id]))),
    stall(block: Promise<void>) { stalled = block; } };
}

it.each([false, true])("recovers a busy phone window without changing the route or page (routed=%s)", async routed => {
  const { open, rows, full, physical } = await graph(routed);
  rows.push(message(0), message(1), message(2));
  const busy = { kind: "unavailable", reason: "busy" } as const;
  physical.mockResolvedValueOnce(busy);
  const current = await open();
  expect(current.entries.map(row => row.id)).toEqual(["m1", "m2"]);
  expect(current.before).toBeTruthy();
  physical.mockResolvedValueOnce(busy);
  const previous = await open(current.before);
  expect(previous.entries.map(row => row.id)).toEqual(["m0"]);
  expect(physical).toHaveBeenCalledTimes(4);
  expect(full).not.toHaveBeenCalled();
});

it.each([false, true])("reads a bounded verified phone screen through the shipping session (routed=%s)", async routed => {
  const { open, rows, full, physical, phone, hop, measure, reset, report, finishRead } = await graph(routed);
  expect(phone.session.features & Feature.CORE_HISTORY_WINDOW).toBe(Feature.CORE_HISTORY_WINDOW);
  if (routed) expect(hop.client.features & Feature.CORE_HISTORY_WINDOW).toBe(Feature.CORE_HISTORY_WINDOW);
  expect(phone.viewer.historyWindow).toBe(true);
  const subscribed = measure();
  let total = 0;
  for (let i = 1; i <= 64; i++) {
    rows.push(message(i));
    const page = await open();
    total += bytes(page);
    expect(page.entries.map(row => row.id)).toEqual(rows.slice(-2).map(row => row.id));
    expect(page.entries.map(row => row.type === "message" && row.text)).toEqual(rows.slice(-2).map(row => row.type === "message" && row.text));
    await subscribed(i);
    finishRead();
    if ([16, 32, 64].includes(i)) {
      report("append-" + i);
      expect(total).toBe(size * i);
    }
  }
  expect(physical).toHaveBeenCalledTimes(64);
  reset();
  const same = await open();
  await subscribed(65);
  finishRead();
  report("reopen");
  expect(same.kind).toBe("unchanged");
  expect(bytes(same)).toBe(0);
  const earlier = await open(same.before);
  expect(earlier.snapshot).toBeUndefined();
  expect(earlier.entries.map(row => row.id)).toEqual(["m61", "m62"]);
  expect(bytes(earlier)).toBe(0);
  expect(physical).toHaveBeenCalledTimes(66);
  expect(full).not.toHaveBeenCalled();
});

it.each([false, true])("denies a withdrawn thread and never retries it on another protocol (routed=%s)", async routed => {
  const g = await graph(routed);
  g.rows.push(message(1, "private"));
  const unblock = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const prior = g.physical.getMockImplementation()!;
  g.physical.mockImplementation(async req => { entered.resolve(); return prior(req); });
  g.stall(unblock.promise);
  const result = g.open();
  await entered.promise;
  (routed ? g.owner : g.gateway).state.listed = false;
  unblock.resolve();
  await expect(result).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(g.cache.pressure().bytes).toBe(0);
  expect(g.physical).toHaveBeenCalledOnce();
  expect(g.full).not.toHaveBeenCalled();
});

it.each([false, true])("admits only the phone projection and joins the selected writer (routed=%s)", async routed => {
  const g = await graph(routed);
  g.rows.push(message(1, "before"));
  const forbidden = encodeValue(windowRequest, { thread: target, screen: "wide" });
  if (!(forbidden instanceof Map)) throw new Error();
  await expect(g.phone.viewer.read("thread.window", forbidden, g.remote)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(g.physical).not.toHaveBeenCalled();
  await g.open();
  g.emit("turn/started", {});
  g.emit("item/started", { item: { type: "agentMessage", id: "growing" } });
  const delta = (delta: string) => g.emit("item/agentMessage/delta", { itemId: "growing", delta });
  delta("λ");
  const page = await g.open();
  expect(page.entries.at(-1)).toMatchObject({ type: "message", id: "growing", text: "λ" });
  const changes: string[] = [];
  const ready = Promise.withResolvers<void>();
  g.phone.viewer.followThread(page, change => {
    if (change.kind === "item") { changes.push(change.text); ready.resolve(); }
    return true;
  });
  await setImmediate();
  delta("🪟");
  g.live.read(JSON.stringify([thread.backend, thread.id]));
  await ready.promise;
  expect(changes).toEqual(["🪟"]);
  const replay = await g.open();
  expect(bytes(replay)).toBe(4);
  expect(replay.entries.at(-1)).toMatchObject({ text: "λ🪟" });
  expect(g.full).not.toHaveBeenCalled();
});

it.each([false, true])("captures a first live writer during final visibility validation (routed=%s)", async routed => {
  const g = await graph(routed);
  g.rows.push(message(1, "before"));
  const selected = routed ? g.owner : g.gateway;
  let published = false;
  selected.state.indexed = async () => {
    if (published || !g.physical.mock.calls.length) return;
    published = true;
    g.emit("turn/started", {});
    g.emit("item/started", { item: { type: "agentMessage", id: "new" } });
    g.emit("item/agentMessage/delta", { itemId: "new", delta: "first" });
    g.live.read(JSON.stringify([thread.backend, thread.id]));
  };
  const page = await g.open();
  expect(published).toBe(true);
  expect(page.entries.at(-1)).toMatchObject({ type: "message", id: "new", text: "first" });
  expect(g.physical).toHaveBeenCalledOnce();
  expect(g.full).not.toHaveBeenCalled();
});

it.each([false, true])("follows a multibyte writer beyond the first displayed fragment (routed=%s)", async routed => {
  const g = await graph(routed);
  await g.open();
  g.emit("turn/started", {});
  g.emit("item/started", { item: { type: "agentMessage", id: "growing" } });
  const delta = (delta: string) => g.emit("item/agentMessage/delta", { itemId: "growing", delta });
  const initial = "λ".repeat(9000);
  delta(initial);
  const page = await g.open();
  // The tail is under one piece, so the screen also holds the piece before
  // it. Only the tail carries the writer's offset.
  expect(page.entries).toMatchObject([
    { type: "message", id: "growing", trailingBytes: Buffer.byteLength(initial) - size },
    { type: "message", id: "growing", partial: true, liveEnd: Buffer.byteLength(initial) },
  ]);
  const changes: string[] = [];
  const applied = Promise.withResolvers<void>();
  g.phone.viewer.followThread(page, change => {
    if (change.kind === "item") { changes.push(change.text); applied.resolve(); }
    return true;
  });
  await setImmediate();
  delta("🪟");
  g.live.read(JSON.stringify([thread.backend, thread.id]));
  await applied.promise;
  // A suffix is one visible piece, but subsequent appends use the writer's
  // entire UTF-8 length. Missing messages remain behind an explicit gap.
  expect(changes).toEqual(["🪟"]);
  const refreshed = await g.open();
  expect(bytes(refreshed)).toBe(4);
  expect(refreshed.before).toBeUndefined();
  expect(refreshed.entries.map(row => row.type === "message" ? row.text : "").join("")).toBe(initial + "🪟");
});

it.each([false, true])("shows the piece before a one-byte tail within the phone's budget (routed=%s)", async routed => {
  const { open, rows, full, physical } = await graph(routed);
  const text = "a".repeat(size) + "Z";
  rows.push(message(0, "question"), message(1, text));
  const page = await open();
  expect(page.entries.map(row => row.type === "message" && [row.id, row.bytes, row.trailingBytes]))
    .toEqual([["m0", 8, 0], ["m1", size, 1], ["m1", 1, 0]]);
  expect(page.entries.slice(1).map(row => row.type === "message" && row.text).join("")).toBe(text);
  expect(page.before).toBeUndefined();
  expect(bytes(page)).toBe(8 + size + 1);
  expect(physical).toHaveBeenCalledTimes(2);
  const same = await open();
  expect(same.entries.map(row => row.type === "message" && row.text)).toEqual(page.entries.map(row => row.type === "message" && row.text));
  expect(bytes(same)).toBe(0);
  expect(full).not.toHaveBeenCalled();
});

it.each([false, true])("reuses the saved piece before a short tail after a restart (routed=%s)", async routed => {
  const g = await graph(routed);
  g.rows.push(message(1, "a".repeat(size) + "Z"));
  const shown = await g.open();
  // What the phone keeps: the tail under its item and the piece under its key.
  const saved = shown.entries.flatMap(row => row.type === "message"
    ? [{ key: row.trailingBytes ? "pwf3:piece:" + row.key : row.id, role: row.role, text: row.text }] : []);
  expect(saved.map(row => row.text.length)).toEqual([size, 1]);
  const again = await g.phone.viewer.readWindow(new ViewerHistory(), { ...thread, remote: g.remote }, undefined,
    () => routed ? 7 : 15, saved);
  expect(again.entries.map(row => row.type === "message" && row.text)).toEqual(saved.map(row => row.text));
  expect(bytes(again)).toBe(0);
  expect(g.full).not.toHaveBeenCalled();
});

it.each([false, true])("fails a first screen that a newer read replaced while it read on (routed=%s)", async routed => {
  const g = await graph(routed);
  g.rows.push(message(1, "a".repeat(size) + "Z"));
  const held = Promise.withResolvers<void>();
  g.physical.mockImplementationOnce(async request => replayTail(request, g.rows));
  g.physical.mockImplementationOnce(async request => {
    await held.promise;
    return replayTail(request, g.rows);
  });
  const older = g.open();
  older.catch(() => {});
  await vi.waitFor(() => expect(g.physical).toHaveBeenCalledTimes(2));
  // The tail alone must not be painted, or move the live cut, after this.
  const newer = g.open();
  held.resolve();
  expect((await newer).entries.map(row => row.type === "message" && row.bytes)).toEqual([size, 1]);
  await expect(older).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
  expect(g.full).not.toHaveBeenCalled();
});

it.each([false, true])("offers a routed viewport only on a supporting owner session (older=%s)", async older => {
  const g = await graph(true, 16, older);
  const result = await g.phone.viewer.read("collection.read", tuple(1, tuple("gateway", "summary"), undefined, 50));
  const coverage = fields(result.get(10)).get(1);
  if (!Array.isArray(coverage)) throw Error("Missing coverage");
  const entry = coverage.map(fields).find(row => row.get(1) === g.owner.id);
  expect(entry?.get(3)).toBe(7);
  expect(entry?.get(7)).toBe(older ? undefined : true);
  expect(g.physical).not.toHaveBeenCalled();
  expect(g.full).not.toHaveBeenCalled();
});

it("never enables the compact operation on an unverified ingress", async () => {
  const g = await graph(false);
  const unverified = await connectPhone(g.gateway, g.reads, 15n, undefined, false);
  onTestFinished(() => unverified.close());
  expect(unverified.viewer.historyWindow).toBe(false);
  await expect(unverified.viewer.readWindow(g.cache, thread, undefined, () => 15))
    .rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(g.physical).not.toHaveBeenCalled();
  expect(g.full).not.toHaveBeenCalled();
});

it.each([false, true])("rebuilds bounded coverage from the paired saved copy after restart (routed=%s)", async routed => {
  const g = await graph(routed);
  const saved = Array.from({ length: 500 }, (_, i) => ({ key: "m" + i, role: "assistant", text: String(i) }));
  // Restored message IDs are display locators. A match still needs an
  // authorized owner read and a digest of the complete surviving prefix.
  g.rows.push(message(496, "496"), message(497, "edited"), message(498, "498"), message(499, "499🪟"));
  const cache = new ViewerHistory();
  const read = g.phone.viewer.readWindow(cache, { ...thread, remote: g.remote }, undefined,
    () => routed ? 7 : 15, saved);
  const answer = await read;
  expect(bytes(answer)).toBe(Buffer.byteLength("edited🪟"));
  expect(answer.entries.map(item => item.type === "message" && item.text)).toEqual(["496", "edited", "498", "499🪟"]);
  expect(answer.kind).toBe("delta");
  expect(g.physical).toHaveBeenCalledOnce();
  const next = await g.phone.viewer.readWindow(cache, { ...thread, remote: g.remote }, undefined, () => routed ? 7 : 15);
  expect(bytes(next)).toBe(0);
  expect(next.kind).toBe("unchanged");
  expect(g.full).not.toHaveBeenCalled();
});

it("keeps a stale saved projection out of a revoked in-flight selection", async () => {
  const g = await graph(true);
  g.rows.push(message(1, "origin"));
  let allowed = 7;
  const saved = [{ key: "m1", role: "assistant", text: "origin" }];
  const answer = g.phone.viewer.readWindow(g.cache, { ...thread, remote: g.remote }, undefined, () => allowed, saved);
  allowed = 0;
  await expect(answer).rejects.toBeDefined();
  expect(g.physical).not.toHaveBeenCalled();
  expect(g.cache.pressure().bytes).toBe(0);
});

it.each([false, true])("renews a single saved item without moving the live subscription (routed=%s)", async routed => {
  const g = await graph(routed);
  g.rows.push(message(27, "unchanged"));
  const [focus] = (await g.open()).entries;
  if (focus?.type !== "message") throw Error();
  g.rows.push(message(103, "newest"));
  const current = await g.open();
  const point = () => g.phone.viewer.readWindow(g.cache, { ...thread, remote: g.remote }, undefined,
    () => routed ? 7 : 15, undefined, focus);
  const only = await point();
  expect(only.snapshot).toBeUndefined();
  expect(only.entries).toMatchObject([{ id: "m27", text: "unchanged" }]);
  expect(bytes(only)).toBe(0);
  g.rows[0] = message(27, "edited");
  expect(bytes(await point())).toBe(6);
  const applied = Promise.withResolvers<string>();
  g.phone.viewer.followThread(current, change => {
    if (change.kind === "item") applied.resolve(change.text);
    return true;
  });
  g.emit("turn/started", {});
  g.emit("item/started", { item: { type: "agentMessage", id: "next" } });
  g.emit("item/agentMessage/delta", { itemId: "next", delta: "still live" });
  g.live.read(JSON.stringify([thread.backend, thread.id]));
  expect(await applied.promise).toBe("still live");
  expect(g.full).not.toHaveBeenCalled();
});

it.each([false, true])("keeps one dashboard and the selected live transcript on the same connection (routed=%s)", async routed => {
  const g = await graph(routed);
  const { viewer, closed } = g.phone;
  const initial = await viewer.read("collection.read", tuple(1, tuple("gateway", "summary"), undefined, 50));
  const listener = { ready: vi.fn(), batch: vi.fn(), reset: vi.fn() };
  const follow = () => viewer.followDashboard(fields(initial.get(3)), listener);
  follow();
  await vi.waitFor(() => expect(listener.ready).toHaveBeenCalledTimes(1), { interval: 5 });
  g.emit("turn/started", {});
  g.emit("item/started", { item: { type: "agentMessage", id: "growing" } });
  const delta = (delta: string) => {
    g.emit("item/agentMessage/delta", { itemId: "growing", delta });
    g.live.read(JSON.stringify([thread.backend, thread.id]));
  };
  delta("A");
  const page = await g.open();
  const text: string[] = [];
  viewer.followThread(page, change => {
    if (change.kind === "item") text.push(change.text);
    return true;
  });
  // Replacing the dashboard and reopening it from the saved cursor must
  // leave a different subscription's acknowledgement and reducer intact.
  viewer.closeDashboard();
  follow();
  await vi.waitFor(() => expect(listener.ready).toHaveBeenCalledTimes(2), { interval: 5 });
  delta("B");
  await vi.waitFor(() => expect(text).toEqual(["B"]), { interval: 5 });
  viewer.closeDashboard();
  delta("C");
  await vi.waitFor(() => expect(text).toEqual(["B", "C"]), { interval: 5 });
  expect(g.physical).toHaveBeenCalledTimes(1);
  expect(closed).not.toHaveBeenCalled();
  expect(listener.reset).not.toHaveBeenCalled();
});

it.each([false, true])("releases the producer when the phone closes only its transcript (routed=%s)", async routed => {
  const g = await graph(routed);
  const { viewer, closed } = g.phone;
  const start = new AbortController();
  const changed = vi.fn();
  viewer.focusThread(start.signal, changed, vi.fn());
  g.rows.push(message(1, "first"));
  g.emit("turn/started", {});
  g.emit("item/started", { item: { type: "agentMessage", id: "next" } });
  const delta = () => {
    g.emit("item/agentMessage/delta", { itemId: "next", delta: "." });
    g.live.read(JSON.stringify([thread.backend, thread.id]));
  };
  const page = await g.open();
  const seen = vi.fn(() => true);
  viewer.followThread(page, seen);
  delta();
  await vi.waitFor(() => expect(seen).toHaveBeenCalled(), { interval: 5 });
  const before = seen.mock.calls.length;
  expect(g.interested()).toBe(true);
  start.abort();
  await vi.waitFor(() => expect(g.interested()).toBe(false), { interval: 5 });
  delta();
  const next = new AbortController();
  viewer.focusThread(next.signal, changed, vi.fn());
  const reopened = await g.open();
  expect(reopened.entries.at(-1)).toMatchObject({ text: ".." });
  expect(seen).toHaveBeenCalledTimes(before);
  expect(changed).not.toHaveBeenCalled();
  expect(closed).not.toHaveBeenCalled();
  next.abort();
  await vi.waitFor(() => expect(g.interested()).toBe(false), { interval: 5 });
});

it.each([false, true])("cancels a pending producer before a hidden screen can attach (routed=%s)", async routed => {
  const g = await graph(routed);
  const start = new AbortController();
  g.phone.viewer.focusThread(start.signal, vi.fn(), vi.fn());
  const gate = Promise.withResolvers<void>();
  g.stall(gate.promise);
  g.rows.push(message(1, "in flight"));
  try {
    const pending = g.open();
    await vi.waitFor(() => expect(g.physical).toHaveBeenCalledOnce(), { interval: 5 });
    expect(g.interested()).toBe(true);
    start.abort();
    await expect(pending).rejects.toMatchObject({ code: E.ERR_CANCELLED });
    await vi.waitFor(() => expect(g.interested()).toBe(false), { interval: 5 });
    expect(g.cache.pressure().bytes).toBe(0);
    expect(g.phone.closed).not.toHaveBeenCalled();
  } finally { gate.resolve(); }
});

it.each([false, true])("recovers live text skipped by a failed head refresh exactly once (routed=%s)", async routed => {
  const g = await graph(routed);
  g.rows.push(message(1, "start"));
  const start = new AbortController();
  const changed = vi.fn();
  g.phone.viewer.focusThread(start.signal, changed, vi.fn());
  g.emit("turn/started", {});
  g.emit("item/started", { item: { type: "agentMessage", id: "next" } });
  const page = await g.open();
  const pieces: string[] = [];
  g.phone.viewer.followThread(page, change => {
    if (change.kind === "item") pieces.push(change.text);
    return true;
  });
  const delta = (delta: string) => {
    g.emit("item/agentMessage/delta", { itemId: "next", delta });
    g.live.read(JSON.stringify([thread.backend, thread.id]));
  };
  delta("A");
  await vi.waitFor(() => expect(pieces).toEqual(["A"]), { interval: 5 });
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  g.physical.mockImplementationOnce(async () => {
    entered.resolve();
    await gate.promise;
    throw new Error("provider temporarily unavailable");
  });
  const pending = g.open();
  await entered.promise;
  const deliveries = vi.spyOn(ViewerInterests.prototype, "receive");
  try {
    delta("B");
    delta("C");
    // Deliberately deliver through both encrypted hops before rejecting
    // the outstanding provider read. No timing or cross-lane assumptions.
    await vi.waitFor(() => expect(deliveries.mock.calls.filter(([, type]) =>
      type === Pwf3FrameType.EventStream.EVENT_BATCH)).toHaveLength(2), { interval: 5 });
  } finally {
    deliveries.mockRestore();
    gate.resolve();
  }
  await expect(pending).rejects.toBeTruthy();
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1), { interval: 5 });
  expect(pieces).toEqual(["A"]);
  expect((await g.open()).entries.at(-1)).toMatchObject({ text: "ABC" });
  expect(g.phone.closed).not.toHaveBeenCalled();
  start.abort();
});

it.each([false, true])("keeps the earlier phone cut while completions outpace the provider (routed=%s)", async routed => {
  const g = await graph(routed);
  const changed = vi.fn();
  const reduced = vi.fn();
  g.phone.viewer.focusThread(new AbortController().signal, changed, reduced);
  for (let i = 1; i <= 1024; i++) g.rows.push(message(i));
  const read = g.physical.getMockImplementation()!;
  g.physical.mockImplementationOnce(async request => {
    const page = await read(request);
    for (let i = 1025; i <= 1028; i++) {
      g.rows.push(message(i));
      g.emit("item/completed", { item: { type: "agentMessage", id: "m" + i } });
    }
    g.invalidate();
    return page;
  });
  const older = await g.open();
  expect(older.entries.map(row => row.id)).toEqual(["m1023", "m1024"]);
  expect(g.physical).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1), { interval: 5 });
  const current = await g.open();
  expect(current.entries.map(row => row.id)).toEqual(["m1027", "m1028"]);
  expect(current.snapshot!.epoch).not.toBe(older.snapshot!.epoch);
  expect(g.physical).toHaveBeenCalledTimes(2);
  g.active.mockClear();
  for (let i = 0; i < 8; i++) g.emit("item/completed", { item: { type: "commandExecution", id: "idle" + i } });
  expect(g.active).not.toHaveBeenCalled();
  expect(reduced).not.toHaveBeenCalled();
  expect(g.full).not.toHaveBeenCalled();
  expect(g.phone.closed).not.toHaveBeenCalled();
});

it.each([false, true])("distinguishes a rotated phone history from a real withdrawal (routed=%s)", async routed => {
  const g = await graph(routed);
  g.rows.push(message(1, "saved"));
  await g.open();
  const bytes = g.cache.pressure().bytes;
  expect(bytes).toBeGreaterThan(0);
  const read = g.physical.getMockImplementation()!;
  for (const event of ["edit", "replace", "terminal", "withdraw", "withdraw-edit"]) {
    const revoked = event.startsWith("withdraw");
    g.active.mockReturnValue("a");
    g.physical.mockImplementationOnce(async request => {
      const page = await read(request);
      if (event.endsWith("edit")) g.emit("item/completed", { turnId: "earlier", item: { id: "old" } });
      if (event === "terminal") g.emit("turn/completed", {});
      if (revoked) (routed ? g.owner : g.gateway).state.listed = false;
      g.emit("item/completed", { item: { type: "agentMessage", id: "next" } });
      // A replacement can become authoritative before its start is delivered.
      if (event === "replace") g.active.mockReturnValue("b");
      g.invalidate();
      return page;
    });
    await expect(g.open()).rejects.toMatchObject({ code: revoked ? E.ERR_SCOPE_DENIED : E.ERR_CURSOR_EXPIRED });
    expect(g.cache.pressure().bytes).toBe(revoked ? 0 : bytes);
    if (event === "withdraw") {
      (routed ? g.owner : g.gateway).state.listed = true;
      await g.open();
    }
  }
  expect(g.full).not.toHaveBeenCalled();
});

it.each([false, true])("keeps a late phone answer bound to its own producer claim (routed=%s)", async routed => {
  const g = await graph(routed);
  const selection = vi.spyOn(ConnectFeed.prototype, "select");
  const selected = () => {
    const feed = selection.mock.contexts.at(-1);
    if (!(feed instanceof ConnectFeed)) throw new Error("missing selected phone feed");
    return feed;
  };
  const read = g.physical.getMockImplementation()!;
  const newer = new AbortController();
  g.rows.push(message(1, "before"));
  try {
    g.physical.mockImplementationOnce(async request => {
      const page = await read(request);
      // The same phone selected this thread again while its first answer
      // was delayed. Only the newer request may finish across a refresh.
      selected().select(target, true, newer.signal);
      g.emit("item/completed", { item: { type: "agentMessage", id: "m2" } });
      g.invalidate();
      return page;
    });
    await expect(g.open()).rejects.toMatchObject({ code: E.ERR_CURSOR_EXPIRED });
    expect(g.cache.pressure().bytes).toBe(0);
    expect(selected().holds(newer.signal)).toBe(true);
  } finally {
    newer.abort();
    selection.mockRestore();
  }
});

// The phone shares the store with the desktop and asks for the compact
// screen. Before the bytes were shared, a fifth thread displaced the first.
const phoneThreads = Array.from({ length: 8 }, (_, i) => "t" + i);
for (const routed of [false, true]) {
  it.each([1, 4, 5, 8])(`reopens %i phone threads in turn without a body (routed=${routed})`, async views => {
    const g = await graph(routed, 16, false, phoneThreads);
    const source = new Map(phoneThreads.map(id => [id, [message(1, id.padEnd(size, "x"))]]));
    g.physical.mockImplementation(async request => replayTail(request, source.get(request.threadId)!));
    const ids = phoneThreads.slice(0, views);
    const pass = async () => {
      let sent = 0;
      for (const id of ids) {
        const page = await g.open(undefined, id);
        expect(page.entries.map(row => row.type === "message" && row.text)).toEqual(source.get(id)!.map(row => row.type === "message" && row.text));
        sent += bytes(page);
      }
      return sent;
    };
    expect([await pass(), await pass()]).toEqual([views * size, 0]);
    expect(g.cache.pressure()).toMatchObject({ bytes: views * size, views });
    // Only the thread read last stays followed, however many are held.
    // The release of the one before it may still be crossing a routed link.
    await vi.waitFor(() => expect(ids.filter(id => g.interested(id))).toEqual(ids.slice(-1)), { interval: 5, timeout: 2000 });
    if (views < 8) return;
    // One edit and four small refreshes send that text alone.
    source.set("t3", [message(1, "!".repeat(size))]);
    expect(await pass()).toBe(size);
    for (let round = 2; round <= 5; round++) {
      for (const id of ids) source.get(id)!.push(message(round, id + " refresh " + round));
      expect([await pass(), await pass()]).toEqual([8 * 12, 0]);
    }
    // A withdrawn listing forgets all eight at the first refusal.
    g.listing.open = false;
    await expect(g.open(undefined, "t0")).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
    expect(g.cache.pressure()).toMatchObject({ bytes: 0, views: 0 });
    g.listing.open = true;
    expect([await pass(), await pass()]).toEqual([8 * (size + 4 * 12), 0]);
    expect(g.full).not.toHaveBeenCalled();
  });
}

it.runIf(process.env.PWRAGENT_MEASURE_HISTORY === "1").each([false, true])(
  "bounds phone subscription churn and background traffic (routed=%s)", async routed => {
    const g = await graph(routed);
    const { viewer } = g.phone;
    const messageText = "first".padEnd(size, "x");
    g.rows.push(message(1, messageText));
    const changed = vi.fn();
    const seen = vi.fn(() => true);
    const subscribed = g.measure();
    for (let i = 0; i < 4; i++) {
      const focus = new AbortController();
      viewer.focusThread(focus.signal, changed, vi.fn());
      const page = await g.open();
      expect(page.entries).toMatchObject([{ id: "m1", text: messageText }]);
      expect(bytes(page)).toBe(i === 0 ? size : 0);
      viewer.followThread(page, seen);
      await subscribed(i + 1);
      expect(g.interested()).toBe(true);
      focus.abort();
      await vi.waitFor(() => expect(g.interested()).toBe(false), { interval: 5 });
      g.finishRead();
    }
    g.report("churn");
    g.reset();
    // Flush the actual owner writer on every delta with the session open
    // but no transcript selected. A new focus proves that the input landed.
    g.emit("turn/started", {});
    g.emit("item/started", { item: { type: "agentMessage", id: "next" } });
    for (let i = 0; i < 64; i++) {
      g.emit("item/agentMessage/delta", { itemId: "next", delta: "." });
      g.live.read(JSON.stringify([thread.backend, thread.id]));
    }
    await setImmediate();
    g.report("background");
    g.reset();
    expect(g.interested()).toBe(false);
    expect(seen).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(g.phone.closed).not.toHaveBeenCalled();
    const focus = new AbortController();
    viewer.focusThread(focus.signal, changed, vi.fn());
    const page = await g.open();
    expect(page.entries).toMatchObject([
      { type: "message", id: "m1", text: messageText },
      { type: "message", id: "next", text: ".".repeat(64) },
    ]);
    await subscribed(5);
    g.finishRead();
    g.report("resume");
    expect(g.full).not.toHaveBeenCalled();
    focus.abort();
  },
);
