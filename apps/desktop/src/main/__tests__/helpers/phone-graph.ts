import { getEventListeners } from "node:events";
import type fc from "fast-check";
import { expect, onTestFinished, vi } from "vitest";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { body } from "@pwragent/federation/pwf3-navigation/wire";
import { Pwf3PeerRole } from "@pwragent/shared/contracts/pwf3";
import { DesktopFederationRuntime } from "../../federation/federation-runtime";
import { ConnectReads } from "../../federation/connect-reads";
import type { ConnectLinksPort } from "../../federation/connect-links";
import { connectPhone, phoneIdentity, type PhoneTransport } from "./connect-phone";
import { gatewayId, link, topology } from "./connect-topology";
import { createSimulatedClock, drainSchedulerUntil, SimulatedEnvelopeQueue } from "./dst-kit";

const ownerId = (n: number) => "00000000-0000-4000-8000-" + String(n + 1).padStart(12, "0");
export const requestId = (n: number) => "10000000-0000-4000-8000-" + String(n).padStart(12, "0");

/** Packet faults act on actual serialized records. Each live stream preserves
 * record order; independent owner completions and replacement streams can race. */
class PhoneWire implements PhoneTransport {
  readonly held = new SimulatedEnvelopeQueue<() => void>();
  readonly received: Pwf3Frame[] = [];
  readonly records: { frame: Pwf3Frame; held: boolean; delivered: boolean }[] = [];
  readonly bytes = { up: 0, down: 0 };
  hold = false;
  writing?: Pwf3Frame;
  private pending = 0;
  private tails = { up: Promise.resolve(), down: Promise.resolve() };
  get idle() { return this.pending === 0; }
  constructor(private readonly scheduler: () => fc.Scheduler, readonly now: () => number) {}
  deliver(direction: "up" | "down", bytes: Uint8Array, receive: (bytes: Uint8Array) => void) {
    const copy = Uint8Array.from(bytes);
    this.bytes[direction] += copy.length;
    const record = direction === "down" && this.writing
      ? { frame: this.writing, held: this.hold, delivered: false } : undefined;
    if (record) this.records.push(record);
    const deliver = () => { receive(copy); if (record) record.delivered = true; };
    if (direction === "down" && this.hold) {
      this.held.enqueue(deliver);
      return;
    }
    this.pending++;
    this.tails[direction] = this.tails[direction]
      .then(() => this.scheduler().schedule(Promise.resolve(), "phone wire " + direction))
      .then(deliver).finally(() => { this.pending--; });
  }
}

/** Real viewer, phoneOptions, encrypted Sessions, gateway handlers and owner
 * adapters. Provider effects/receipt storage, the outer Access result and the
 * preview handoff port are controlled. No UI or physical device is exercised. */
export async function phoneGraph(scheduler: fc.Scheduler, owners = 2, preview = false, ownerVersion = 12, phoneVersion?: number) {
  const clock = createSimulatedClock();
  const t = await topology(gatewayId, Array.from({ length: owners }, (_, n) => ownerId(n)), undefined, undefined, undefined, preview);
  t.reads.dispose();
  const bridge = t.gateway.connectBridge;
  const runtime = preview ? new DesktopFederationRuntime() : undefined;
  const legacy = vi.fn(() => { throw new Error("Unexpected legacy RPC"); });
  const directory = { stale: false };
  if (runtime) Object.assign(runtime, {
    application: t.gateway.app, localInstanceId: t.gateway.id, rpcFor: legacy,
    visiblePeers: () => t.owners.map(owner => ({ id: owner.id, status: "connected",
      capabilities: owner.preview ? ["service_forward_v1", "service_forward_v2"] : [],
      receiverPermissions: directory.stale ? undefined : owner.permissions })),
    viewerCapabilitiesFor: (id: string) => t.owners.find(owner => owner.id === id)?.preview
      ? ["service_forward_v1", "service_forward_v2"] : [],
  });
  const openedLinks: string[] = [];
  const openedRequests: Parameters<ConnectLinksPort["open"]>[1][] = [];
  const closedLinks: string[] = [];
  const linksPort: ConnectLinksPort = {
    allows: (session, owner) => {
      if (owner === undefined) return (session.scopes & 7n) === 7n;
      const target = bridge.ownerThreads(session, owner);
      return typeof target !== "string" && (target.grant & 7) === 7;
    },
    async open(device, request, signal) {
      if (runtime) return runtime.openPhoneLink(device, request, signal);
      await scheduler.schedule(Promise.resolve(), "preview backend admission");
      signal.throwIfAborted();
      openedLinks.push(device);
      openedRequests.push(request);
      // This is a gateway handoff probe only: the runtime's owner forwarding
      // policy and socket effect are not exercised by this controlled port.
      return { check() {}, async connect() { throw new Error("No socket requested by this fixture"); },
        close() { closedLinks.push(device); } };
    },
  };
  const gatewayReads = new ConnectReads({ ...t.gateway.owner, links: linksPort, gateway: {
    local: () => t.gateway.id, owners: phone => bridge.summaryOwners(phone),
    access: phone => bridge.threadAccess(phone), threads: (phone, owner) => bridge.ownerThreads(phone, owner),
    version: (phone, owner) => bridge.ownerVersion(phone, owner),
    retained: (_device, _grants, previous) => bridge.remainingSummaryOwners(previous),
    setEventSubscriptions() {},
  } });
  const stopPolicy = bridge.onSummaryPolicyChanged(() => gatewayReads.refreshDashboard());
  const frames: { source: string; frame: Pwf3Frame }[] = [];
  const traffic: { source: string; direction: "sent" | "received"; lane: number; type: number; bytes: number }[] = [];
  const reads = new Map<string, number>();
  const links = [] as Awaited<ReturnType<typeof link>>[];
  const stops: (() => void)[] = [];
  type Phone = Awaited<ReturnType<typeof connectPhone>> & { wire: PhoneWire };
  const phones: Phone[] = [];
  const user = phoneIdentity();
  async function until(done: () => boolean) {
    await drainSchedulerUntil(scheduler, done, 20000);
  }
  async function settle<T>(promise: Promise<T>): Promise<T> {
    let done = false;
    const result = promise.then(value => ({ value }), error => ({ error })).finally(() => { done = true; });
    await until(() => done);
    const outcome = await result;
    if ("error" in outcome) throw outcome.error;
    return outcome.value;
  }
  function trace(source: string, session: Awaited<ReturnType<typeof link>>["server"]) {
    session.observeFrames({
      selected() {},
      sent(lane, type, bytes) { traffic.push({ source, direction: "sent", lane, type, bytes }); },
      received(lane, type, bytes) { traffic.push({ source, direction: "received", lane, type, bytes }); },
    });
    const send = session.send.bind(session);
    const spy = vi.spyOn(session, "send").mockImplementation((frame, collection, routed) => {
      frames.push({ source, frame });
      send(frame, collection, routed);
    });
    const stream = session.sendStream.bind(session);
    const streamSpy = vi.spyOn(session, "sendStream").mockImplementation((frame, ...args) => {
      frames.push({ source, frame });
      return stream(frame, ...args);
    });
    stops.push(() => { spy.mockRestore(); streamSpy.mockRestore(); });
  }
  for (const owner of t.owners) {
    t.gateway.grants.set(owner.id, 7);
    owner.grants.set(t.gateway.id, 7);
    // These are the actual provider await seams, not precomputed answers.
    const read = owner.owner.read.bind(owner.owner);
    vi.spyOn(owner.owner, "read").mockImplementation(async (...args) => {
      reads.set(owner.id, (reads.get(owner.id) ?? 0) + 1);
      await scheduler.schedule(Promise.resolve(), "provider read " + owner.id);
      return read(...args);
    });
    const submit = owner.owner.replies!.submit.bind(owner.owner.replies);
    vi.spyOn(owner.owner.replies!, "submit").mockImplementation(async (...args) => {
      await scheduler.schedule(Promise.resolve(), "owner admission " + owner.id);
      const result = await submit(...args);
      await scheduler.schedule(Promise.resolve(), "owner answer " + owner.id);
      return result;
    });
    const hop = await link(t.gateway, owner, ownerVersion);
    links.push(hop);
    trace(owner.id, hop.server);
  }
  async function dial(scopes = 7n, verified = true): Promise<Phone> {
    const wire = new PhoneWire(() => scheduler, clock.monotonic);
    const phone = await settle(connectPhone(t.gateway, gatewayReads, scopes, user, verified, phoneVersion, wire));
    const active = { ...phone, wire };
    phones.push(active);
    // createConnectRoute does this on WebSocket close, outside phoneOptions.
    phone.session.signal.addEventListener("abort", () => gatewayReads.closed(phone.session), { once: true });
    trace("phone", phone.session);
    const options = phone.session["options"];
    const handle = options.handle;
    const handleSpy = vi.spyOn(options, "handle").mockImplementation((frame, ...args) => {
      wire.received.push(frame);
      return handle(frame, ...args);
    });
    // Observe the frame selected for encoding, not send()'s queued intent.
    // Session writes its encrypted records synchronously after mux.take().
    const mux = phone.session["mux"];
    const take = mux.take.bind(mux);
    const takeSpy = vi.spyOn(mux, "take").mockImplementation((...args) => {
      const item = take(...args);
      if (item) wire.writing = item.frame;
      return item;
    });
    stops.push(() => { handleSpy.mockRestore(); takeSpy.mockRestore(); });
    expect(phone.session.peerRole).toBe(Pwf3PeerRole.client);
    expect(phone.session.peer).toBe(user.id);
    expect(phone.session.authenticatedConnectIngress).toBe(verified);
    expect(phone.viewer.routing).toBe(verified);
    return active;
  }
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    for (const active of phones) active.close();
    for (const hop of links) hop.close();
    gatewayReads.dispose();
    runtime?.stop();
    stopPolicy();
    for (const stop of stops) stop();
    clock.restore();
  }
  onTestFinished(close);
  const phone = await dial();
  return {
    ...t, runtime, legacy, directory, phone, phones, links, frames, traffic, reads, clock, settle, until, dial, close, openedLinks, openedRequests, closedLinks,
    scheduleWith(next: fc.Scheduler) { scheduler = next; },
    async subscribed(active: Phone, owner: string, after = 0) {
      let id = 0;
      await until(() => active.wire.received.some(frame => {
        if (frame.lane !== 3 || frame.frameType !== 2) return false;
        const request = body(frame.payload);
        const route = request.get(5);
        if (request.get(2) !== "thread" || !(route instanceof Map) || route.get(1) !== owner) return false;
        id = Number(request.get(1));
        return id > after && active.wire.records.some(record => record.delivered && record.frame.lane === 3
          && record.frame.frameType === 3 && body(record.frame.payload).get(1) === id);
      }));
      await until(() => active.session.idle && active.wire.idle && scheduler.count() === 0);
      return id;
    },
    async drained() {
      await settle(Promise.resolve());
      await until(() => phones.every(active => active.wire.idle) && scheduler.count() === 0
        && (gatewayReads["relay"]?.["active"].size ?? 0) === 0);
    },
    refresh() { t.refresh(); gatewayReads.refreshDashboard(); },
    async switchOwner() {
      links[0]!.close();
      const hop = await link(t.gateway, t.owners[0]!, ownerVersion);
      links[0] = hop;
      trace(t.owners[0]!.id, hop.server);
      t.refresh();
      gatewayReads.refreshDashboard();
    },
    laneBytes(source: string, direction: "sent" | "received" = "sent") {
      return [1, 2, 3, 4, 5].map(lane => traffic.filter(item => item.source === source && item.direction === direction && item.lane === lane)
        .reduce((sum, item) => sum + item.bytes, 0));
    },
    listeners(active: typeof phone) {
      return ["open", "message", "error", "close"].map(name => getEventListeners(active.socket, name).length);
    },
    bindings() {
      return { feeds: gatewayReads["feeds"].size, relays: gatewayReads["relay"]?.["servers"].size ?? 0,
        pending: [...gatewayReads["relay"]?.["active"].values() ?? []].reduce((sum, n) => sum + n, 0) };
    },
  };
}
