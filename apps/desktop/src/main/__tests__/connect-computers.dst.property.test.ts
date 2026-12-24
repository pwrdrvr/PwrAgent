import fc from "fast-check";
import { expect, it, vi } from "vitest";
import { ConnectBridge } from "@pwragent/federation/pwf3-transport/connect-bridge";
import { fields as rpcFields, type Session } from "@pwragent/federation/pwf3-transport/session";
import { eventFields, eventFrame, openParams } from "@pwragent/federation/pwf3-transport/subscriptions";
import { decodeWireError, type Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3FrameType, WireErrorCode as E, type DetCbor } from "@pwragent/shared/contracts/pwf3";
import { CORE_NATIVE, PeerRole, replayCursor } from "@pwragent/shared/contracts/pwf3-registry";
import { decodeValue } from "@pwragent/shared/contracts/pwf3-schema";
import { ReadError, type DashboardListener, type openViewer } from "../../../../../packages/federation/relay/viewer";
import type { Computer as Pairing } from "../../../../../apps/ios/dashboard";
import { gatewaySession, type GatewayWindow } from "../../../../../apps/ios/gateway";
import { ConnectReads } from "../federation/connect-reads";
import { ScriptedComputer } from "./helpers/connect-computer";
import { dstRunCount } from "./helpers/dst-kit";

const { SUB_OPEN, SUB_ACK, EVENT_BATCH, SUB_RESET } = Pwf3FrameType.EventStream;
const gatewayId = "gateway";
type Fields = Map<number, DetCbor>;
type Viewer = Awaited<ReturnType<typeof openViewer>>;

/** Every owner a frame names in its coverage, order or rows. */
function named(frame: Pwf3Frame) {
  if (frame.lane === 2 && frame.frameType !== 2 || frame.lane === 3 && frame.frameType !== EVENT_BATCH) return [];
  const owners = new Set<string>();
  const each = (list: DetCbor | undefined) => {
    for (const entry of list as Fields[] ?? []) owners.add(entry.get(1) as string);
  };
  if (frame.lane === 2) {
    const page = body(frame.payload).get(1) as Fields;
    each(page.get(6));
    each((page.get(10) as Fields).get(1));
  } else for (const event of eventFields(frame).get(4) as Fields[]) {
    each(event.get(2));
    each(event.get(3));
    each((event.get(4) as Fields).get(1));
  }
  return [...owners];
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * The real gateway, bridge and phone list code in one process. The scheduler
 * owns every other wait: owner answers, the gateway's own index, each event
 * write and each frame in either direction. Lanes stay in order, as on a link.
 */
type Size = readonly [threads: number, page: number];
function world(s: fc.Scheduler, sizes: readonly Size[], version = 6) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
  const bridge = new ConnectBridge();
  const computers = sizes.map(([count, page], n) => {
    const computer = new ScriptedComputer("computer-" + n, count);
    computer.pageLimit = page;
    computer.answer = () => s.schedule(Promise.resolve(), "answer");
    computer.connect(bridge);
    return computer;
  });
  const present = (id: string) => id === gatewayId || computers.some(entry =>
    entry.id === id && !entry.link!.signal.aborted && entry.grant === 7 && entry.listed);
  const reads = new ConnectReads({
    canonicalReview: async () => undefined, read: async () => ({}),
    index: async () => {
      work.local++;
      await s.schedule(Promise.resolve(), "index");
      return { directories: [], threads: [{ id: "000", source: "codex", title: "Local", titleSource: "explicit",
        inbox: { inInbox: false }, updatedAt: 1000, linkedDirectories: [] }] };
    },
    gateway: {
      local: () => gatewayId, owners: phone => bridge.summaryOwners(phone), access: phone => bridge.threadAccess(phone),
      retained: (_device, _grants, owners) => bridge.remainingSummaryOwners(owners), setEventSubscriptions() {},
    },
  } as ConstructorParameters<typeof ConnectReads>[0]);
  bridge.onSummaryPolicyChanged(() => reads.refreshDashboard());
  const work = { local: 0, clears: 0, denied: 0, errors: [] as unknown[] };
  let shown: GatewayWindow | undefined, stop = false;
  let active: { close(): void; list: ReturnType<typeof gatewaySession> } | undefined;

  // The app's supervisor holds one connection and at most one redial.
  let waiting = false;
  function redial() {
    active!.close();
    if (waiting) return;
    waiting = true;
    void s.schedule(Promise.resolve(), "redial").then(() => { waiting = false; dial(); });
  }

  function dial() {
    if (stop) return;
    const life = new AbortController();
    const lane = () => {
      let tail = Promise.resolve();
      return (label: string, run: () => void) => { tail = tail.then(() => s.schedule(Promise.resolve(), label)).then(() => {
        if (!life.signal.aborted) run();
      }).catch(error => { work.errors.push(error); }); };
    };
    const up = lane(), down = [lane(), lane()];
    const pending = new Map<number, (frame: Pwf3Frame) => void>();
    let feed: { id: number; epoch: bigint; applied: bigint; target?: bigint; acked: boolean; listener: DashboardListener;
      life: AbortController } | undefined;
    let stream = 0, subscription = 0;
    const receive = (frame: Pwf3Frame) => {
      if (frame.lane === 2) return pending.get(frame.streamId)?.(frame);
      const data = eventFields(frame);
      if (!feed || data.get(1) !== feed.id) return;
      const current = feed;
      if (frame.frameType === SUB_RESET) {
        feed = undefined;
        current.listener.reset(new ReadError(Number(data.get(3))));
        return;
      }
      if (frame.frameType === SUB_ACK) {
        current.acked = true;
        current.target = decodeValue(replayCursor, data.get(2)!).seq;
      } else {
        expect(current.acked && BigInt(data.get(6) as bigint) === current.epoch
          && BigInt(data.get(2) as bigint) === current.applied).toBe(true);
        current.listener.batch(data);
        current.applied = BigInt(data.get(3) as bigint);
      }
      if (current.target !== undefined && current.applied >= current.target) {
        current.target = undefined;
        current.listener.ready();
      }
    };
    const send = (frame: Pwf3Frame) => {
      if (life.signal.aborted) return;
      // Nothing may leave that names a computer the phone may not see now.
      expect(named(frame).filter(id => !present(id))).toEqual([]);
      if (frame.lane === 3 && frame.frameType === SUB_RESET && eventFields(frame).get(3) === E.ERR_SCOPE_DENIED) work.denied++;
      down[frame.lane - 2]!("frame", () => receive(frame));
    };
    const session = {
      peer: "device-a", localId: gatewayId, signal: life.signal, send: (frame: Pwf3Frame) => {
        try { send(frame); } catch (error) { work.errors.push(error); }
      },
      async sendStream(frame: Pwf3Frame) {
        session.send(frame);
        await s.schedule(Promise.resolve(), "written");
      },
      refresh() {}, onConnectNarrowed() {}, role: PeerRole.owner, peerRole: PeerRole.client, authenticatedConnectIngress: true,
      features: CORE_NATIVE, profiles: new Map([[1, 3], [13, version]]), receiveScopes: 7n, scopes: 7n,
    };
    bridge.phone(session as unknown as Session);
    const viewer = {
      scopes: 7,
      closeDashboard() {
        if (!feed) return;
        const closing = feed.life;
        feed = undefined;
        up("close feed", () => closing.abort());
      },
      followDashboard(cursor: Fields, listener: DashboardListener) {
        expect(feed).toBeUndefined();
        const { epoch, seq } = decodeValue(replayCursor, cursor);
        const id = ++subscription, own = new AbortController();
        feed = { id, epoch, applied: seq, acked: false, listener, life: own };
        const frame = eventFrame(SUB_OPEN, openParams({ subId: id, topic: "dashboard",
          scope: { kind: "gateway", projection: "summary" }, resume: { epoch, seq } }));
        up("open feed", () => void reads.handle(frame, AbortSignal.any([own.signal, life.signal]), session as unknown as Session));
      },
      read(method: string, params: Fields) {
        const { promise, resolve, reject } = Promise.withResolvers<Fields>();
        const streamId = ++stream;
        pending.set(streamId, frame => {
          pending.delete(streamId);
          if (frame.frameType === 2) return resolve(body(frame.payload).get(1) as Fields);
          const error = decodeWireError(frame.payload);
          reject(new ReadError(error.ok ? error.value.code : 0));
        });
        up("request", () => void reads.handle({ lane: 2, streamId, frameType: 1, flags: 0,
          payload: rpcFields(method, 10000, params as never) }, life.signal, session as unknown as Session));
        return promise;
      },
    };
    let ended = false;
    const close = () => {
      if (ended) return;
      ended = true;
      life.abort();
      reads.closed(session as unknown as Session);
    };
    const list = gatewaySession({ id: gatewayId } as Pairing, viewer as unknown as Viewer, {
      active: () => !ended && !stop, retained: () => shown,
      invalidate() { work.clears++; shown = undefined; }, publish(view) { shown = view; },
      fail(error) {
        // The app redials after any error, and nothing here ends its access.
        if (!(error instanceof ReadError)) work.errors.push(error);
        redial();
      },
    });
    active = { close, list };
    void list.start();
  }
  dial();

  const steps = async (count: number) => {
    for (let i = 0; i < count; i++) {
      if (s.count()) await s.waitOne();
      await settle();
    }
  };
  return {
    bridge, reads, computers, work, steps,
    get shown() { return shown; }, get list() { return active!.list; },
    async pass(ms: number) { await vi.advanceTimersByTimeAsync(ms); await settle(); },
    reconnect: redial,
    async quiet() {
      // Long enough for the slowest retry, with every answer now prompt.
      for (let passed = 0; passed < 65000; passed += 1000) {
        for (let n = 0; s.count(); n++) {
          expect(n).toBeLessThan(400);
          await steps(1);
        }
        await vi.advanceTimersByTimeAsync(1000);
        await settle();
      }
    },
    expected() {
      return [undefined, ...computers.filter(entry => present(entry.id) && !entry.refuses)].flatMap(entry =>
        Array.from({ length: entry?.threads ?? 1 }, (_, n) => ({ rank: n,
          owner: entry?.id ?? gatewayId, id: String(n).padStart(3, "0"), title: entry ? "Thread v" + entry.version : "Local" })))
        .sort((a, b) => a.rank - b.rank || (a.owner < b.owner ? -1 : 1));
    },
    close() {
      stop = true;
      active!.close();
      reads.dispose();
      vi.useRealTimers();
    },
  };
}

const who = fc.nat({ max: 2 });
const size = fc.tuple(fc.constantFrom(0, 1, 7, 60), fc.constantFrom(50, 50, 10));
const step = fc.record({
  run: fc.nat({ max: 9 }),
  action: fc.oneof(
    { weight: 5, arbitrary: fc.record({ kind: fc.constant("link" as const), who }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("grant" as const), who }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("refuse" as const), who }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("change" as const), who, threads: fc.constantFrom(0, 1, 7, 60) }) },
    { weight: 2, arbitrary: fc.constant({ kind: "more" as const }) },
    { weight: 1, arbitrary: fc.constant({ kind: "refresh" as const }) },
    { weight: 2, arbitrary: fc.constant({ kind: "reconnect" as const }) },
    { weight: 4, arbitrary: fc.record({ kind: fc.constant("pass" as const), ms: fc.constantFrom(1, 100, 110, 4600) }) },
  ),
});
type Step = typeof step extends fc.Arbitrary<infer T> ? T : never;

async function replay(s: fc.Scheduler, sizes: readonly Size[], steps: readonly Step[], version = 6) {
  const w = world(s, sizes, version);
  try {
    for (const { run, action } of steps) {
      if (action.kind === "pass") await w.pass(action.ms);
      else if (action.kind === "more") { if (w.shown?.next) void w.list.load(w.shown.next); }
      else if (action.kind === "refresh") void w.list.load();
      else if (action.kind === "reconnect") w.reconnect();
      else {
        const computer = w.computers[action.who]!;
        if (action.kind === "link") {
          if (computer.link!.signal.aborted) computer.connect(w.bridge);
          else computer.link!.abort();
        } else if (action.kind === "grant") {
          computer.grant = computer.grant === 7 ? 0 : 7;
          w.bridge.refresh();
        } else {
          if (action.kind === "refuse") computer.refuses = !computer.refuses;
          else { computer.version++; computer.threads = action.threads; }
          w.reads.invalidateRemote(computer.id);
        }
      }
      await w.steps(run);
      expect(w.work.errors).toEqual([]);
    }
    await w.quiet();
    expect(w.work.errors).toEqual([]);
    const rows = w.expected();
    const listed = w.shown?.head.map(({ owner, item }) => ({ owner, id: item.id, title: item.title }));
    // Every shown row is in its place with none missing above it, and the
    // page is full unless an owner's own page ended first.
    expect(listed).toEqual(rows.slice(0, listed!.length).map(({ owner, id, title }) => ({ owner, id, title })));
    expect(listed!.length).toBeGreaterThanOrEqual(Math.min(rows.length, 50, ...w.computers.map(({ pageLimit }) => pageLimit)));
    expect(!!w.shown!.next).toBe(w.shown!.items.size < rows.length);
    // The phone clears only when the gateway had to withdraw something.
    expect(w.work.clears).toBeLessThanOrEqual(w.work.denied);
    // Each step costs at most a full round and the check before a feed starts.
    // A silent computer is asked again, with backoff.
    const reads = w.computers.reduce((sum, computer) => sum + computer.reads, 0);
    expect(reads).toBeLessThanOrEqual(w.computers.length * (8 + 4 * steps.length));
  } finally {
    w.close();
  }
}

it.each([6, 5])("shows exactly what it may, in any order of answers, writes, frames and departures (v%i phone)", async version => {
  await fc.assert(fc.asyncProperty(fc.scheduler(), fc.array(size, { minLength: 3, maxLength: 3 }),
    fc.array(step, { minLength: 1, maxLength: 14, size: "max" }), (s, sizes, steps) => replay(s, sizes, steps, version)),
  { numRuns: dstRunCount(5) });
}, 110000);

/** Runs every task in the order it was scheduled, for a named case. */
function inOrder() {
  const tasks: (() => void)[] = [];
  return {
    count: () => tasks.length,
    schedule: () => new Promise<void>(resolve => { tasks.push(resolve); }),
    waitOne: async () => { tasks.shift()?.(); },
  } as unknown as fc.Scheduler;
}

it("asks a computer again that was too slow to answer when it returned", async () => {
  const w = world(inOrder(), [[7, 50]]);
  try {
    const [computer] = w.computers;
    await w.steps(40);
    expect(w.shown!.items.size).toBe(8);
    computer!.link!.abort();
    await w.steps(10);
    expect(w.shown!.items.size).toBe(1);
    const slow = Promise.withResolvers<void>();
    computer!.gate = slow.promise;
    computer!.connect(w.bridge);
    await w.pass(110);
    await w.pass(4600);
    slow.resolve();
    await w.steps(10);
    expect(w.shown!.items.size).toBe(1);
    // Nothing else happens. No other computer changes and nobody refreshes.
    await w.pass(5200);
    await w.steps(20);
    expect(w.shown!.items.size).toBe(8);
    expect(w.work).toMatchObject({ clears: 0, errors: [] });
  } finally {
    w.close();
  }
});
