import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { expect, it, onTestFinished, vi } from "vitest";
import { readPeer } from "@pwragent/federation/pwf3-navigation/directory";
import { body, record, tuple } from "@pwragent/federation/pwf3-navigation/wire";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { ReplayLog } from "@pwragent/federation/pwf3-transport/replay-log";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { bindSocket, subprotocol } from "@pwragent/federation/pwf3-transport/ws-carrier";
import { commandHash } from "@pwragent/owner-core/pwf3-command-receipts";
import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { Pwf3CollectionId, Pwf3CoreFeature, WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { PeerRole, type Dispatch, type ResourceRef } from "@pwragent/shared/contracts/pwf3-registry";
import { DomainDispatcher, type OwnerCommands, type OwnerQueries } from "../app-server/pwf3-domain-dispatch";
import { historySegments } from "../app-server/pwf3-history-projection";
import type { FederationPtyService, FederationRemotePtyOperations } from "../federation/federation-pty-service";
import type { FederationServices } from "../federation/federation-services";
import { bindApplication } from "../federation/pwf3-application";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { FederationServiceForwarder } from "../federation/federation-service-forwarder";
import { StreamRelay } from "../federation/pwf3-stream-relay";

const C = "device-C";
const roles = { [C]: PeerRole.client, G1: PeerRole.dual, G2: PeerRole.dual, A: PeerRole.owner, B: PeerRole.owner };
type NodeId = keyof typeof roles;
const thread = { backend: "codex", threadId: "t" } as const;
const target = { kind: "thread", thread } as const;
const callerScope = "phone:" + C;
const signal = new AbortController().signal;
const budget = 3000;
const grant = 1023n; // navigation, detail, commands, Git, PTY, TCP and resources
const revision = Buffer.alloc(16, 1);
const preview = Buffer.from("preview");
const shell = { sessionId: "shell", lease: "lease", columns: 80, rows: 24, outputSeq: 0n };
const opened = { sessionId: shell.sessionId, status: "running", cwd: "/", shell: "sh" } as const;
const terminal = { sessionId: shell.sessionId };
const caps: FederationCapability[] = ["thread_navigation", "thread_detail", "turn_control", "gateway_relay",
  "remote_pty", "service_forward_v2", "turn_input_blobs", "file_pull"];
const KiB = 1024;
const MiB = 1024 * KiB;

function statusHead(result: { typedState: { headShaShort?: string } } | { scheduledCount: number }) {
  if (!("typedState" in result)) throw new Error("Expected Git snapshot, received refresh admission");
  return result.typedState.headShaShort;
}

function ok<T>(response: Pwf3IpcResult<T>): T {
  if (!response.ok) throw new Error("PWF3 error " + response.error.code);
  return response.value;
}

async function until(check: () => boolean, label: string) {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start > 1500) throw new Error("Waiting for " + label);
    await delay(1);
  }
}

type Turn = { turnId: string; items: { itemId: string; origin: string; role: "assistant"; content: string; offset: number }[] };
function event(turnId: string, content = turnId): Turn {
  return { turnId, items: [{ itemId: "item", origin: "agent", role: "assistant", content, offset: 0 }] };
}

function feeds() {
  return new ReplayLog<Turn, string[]>([], (state, turn) =>
    state.at(-1) === turn.turnId ? state : [...state.slice(-63), turn.turnId], 16, 9n);
}

type Hop = { method: string; trace: string; path: string[]; to: string; mask: bigint; budget: number };
type Wire = { from: string; to: string; lane: number; type: number; bytes: number; method?: string };

// Sample the actual session queues and credit ledgers, including both ends of
// each link. Keep this white-box probe here rather than exporting test APIs.
function sample(session: Session) {
  const mux = session["mux"];
  const feeds = session["subscriptions"];
  const pending = session["pending"];
  return {
    active: feeds["published"].size + feeds["watched"].size,
    backpressure: pending - session["pendingBulk"] < 2 * MiB || session["paused"],
    retained: pending + mux["lanes"].reduce((sum, lane) => sum + lane.bytes, 0),
    queue: Math.max(...mux["lanes"].map(lane => lane.bytes)),
    stream: Math.max(0, ...[...mux.credit["streams"]].map(([key, bytes]) =>
      key.startsWith("5/") && mux.credit.bulkAvailable !== undefined ? 0 : bytes)),
    bulk: mux.credit.bulkAvailable ?? 0,
    outstanding: 4 * MiB - mux.credit.available,
  };
}

class Trace {
  readonly sessions: Session[] = [];
  readonly frames: Wire[] = [];
  readonly hops: Hop[] = [];
  readonly sockets = new Map<Session, WebSocket>();
  readonly errors: string[] = [];
  readonly laneBytes = new Map<string, number>();
  private readonly forwarding = new Map<string, Hop>();
  readonly raw = new Map<string, number>();
  readonly drainUpload = Promise.withResolvers<void>();
  bytes = 0;
  peak = 0;
  active = 0;
  startMemory = 0;
  memory = 0;
  upload?: Buffer;

  holdReply(at: string) {
    const socket = this.sockets.get(this.sessions.find(s => s.localId === at && s.peer === "A" && !s.signal.aborted)!)!;
    const start = this.frames.length;
    socket.pause();
    return {
      sent: () => this.frames.slice(start).some(f => f.from === "A" && f.to === at && f.lane === 2 && f.type === 2),
      release: () => socket.resume(),
    };
  }

  sample() {
    let retained = 0;
    let active = 0;
    for (const session of this.sessions) {
      const s = sample(session);
      if (!s.backpressure || s.queue > 4 * MiB || s.stream > 512 * KiB || s.bulk < 0 || s.outstanding > 4 * MiB) this.errors.push("credit/queue");
      retained += s.retained;
      active += s.active;
    }
    this.peak = Math.max(this.peak, retained);
    this.active = Math.max(this.active, active);
    const mem = process.memoryUsage();
    this.memory = Math.max(this.memory, mem.heapUsed + mem.external - this.startMemory);
  }

  watch(session: Session, from: string, to: string) {
    this.sessions.push(session);
    // Observe decoded data before Session.dispatch drops unknown stream
    // IDs. Keep payload inspection test-only and out of production telemetry.
    const deliver = session["deliver"].bind(session);
    session["deliver"] = (frame, bytes) => {
      this.receive(session, frame);
      deliver(frame, bytes);
    };
    session.observeFrames({
      selected() {}, received() {},
      sent: (lane, type, bytes, method) => {
        this.frames.push({ from, to, lane, type, bytes, method });
        if (bytes > 16 + ([0, 64, 256, 64, 64, 256][lane] * KiB)) this.errors.push("frame ceiling");
        this.sample();
      },
    });
  }

  checkpoint(name: string, bindings: number[][]) {
    const byLane = Object.fromEntries(this.laneBytes);
    if (process.env.PWF3_GRAPH_METRICS) console.info(JSON.stringify({ name, bindings, byLane }));
    for (const lane of [2, 3, 4]) {
      expect(byLane[C + "/B/" + lane] ?? 0, name).toBe(0);
      expect(byLane["G1/B/" + lane], name).toBeGreaterThan(0);
      expect(byLane[C + "/A/" + lane], name).toBeGreaterThan(0);
    }
    return bindings;
  }

  receive(session: Session, frame: Pwf3Frame) {
    const { lane, frameType: type, payload } = frame;
    const to = session.localId;
    // Count inbound application frames. B has only the G1 consumer.
    // Check the marker again on every other leg to catch misrouted bytes.
    const owner = session.peer === "B" || to === "B" || Buffer.from(payload).includes("busy-B-") ? "B" : "A";
    const key = [to, owner, lane].join("/");
    this.laneBytes.set(key, (this.laneBytes.get(key) ?? 0) + payload.length + 16);
    if ((lane === 2 && type === 1) || (lane === 3 && type === 2)) {
      const fields = body(payload);
      const method = lane === 2 ? String(fields.get(1)) : "thread.subscribe";
      if (fields.has(5)) {
        const route = record(fields.get(5));
        const path = route.get(2) as string[];
        const mask = BigInt(Number(route.get(3)));
        if (path.at(-1) !== session.peer || path.includes(to) || new Set(path).size !== path.length
          || path.length > 3 || route.get(1) !== "A" || path[0] !== C || (mask & ~session.receiveScopes)) {
          this.errors.push("bad route " + method);
        }
        // Dispatch carries the request ID. Other calls in this workload
        // have at most one outstanding route per method. Correlate them
        // by consuming each prefix once, so duplicate forwarding fails.
        const parentKey = method + "/" + path.join("/");
        const parent = this.forwarding.get(parentKey);
        this.forwarding.delete(parentKey);
        const trace = method === "command.dispatch" ? String(fields.get(4)) : parent?.trace ?? "call-" + this.hops.length;
        const left = lane === 2 ? Number(fields.get(2)) : 0;
        if ((path.length > 1 && !parent) || (lane === 2 && left <= 0)
          || (parent && (trace !== parent.trace || left > parent.budget || (mask & ~parent.mask)))) {
          this.errors.push("invalid forwarding " + trace);
        }
        const hop = { method, trace, path, to, mask, budget: left };
        this.hops.push(hop);
        if (to !== "A") this.forwarding.set(parentKey + "/" + to, hop);
      }
    }
    if (lane === 5 && type === 2 && this.upload) {
      const offset = this.raw.get(to) ?? 0;
      const chunk = Buffer.from(payload);
      if (chunk.readBigUInt64BE() !== BigInt(offset)
        || !chunk.subarray(8).equals(this.upload.subarray(offset, offset + chunk.length - 8))) this.errors.push("raw bytes");
      this.raw.set(to, offset + chunk.length - 8);
    }
  }

  async measure<T>(name: string, ceiling: number, run: () => Promise<T>) {
    const start = performance.now();
    const base = this.bytes;
    const mem = process.memoryUsage();
    this.startMemory = mem.heapUsed + mem.external;
    this.memory = this.peak = this.active = 0;
    this.sample();
    const result = await run();
    this.sample();
    const ms = Math.ceil(performance.now() - start);
    const bytes = this.bytes - base;
    const stats = { name, bytes, ms, active: this.active, retained: this.peak, heapAndExternalGrowth: this.memory };
    if (process.env.PWF3_GRAPH_METRICS) console.info(JSON.stringify(stats));
    expect(bytes, name).toBeGreaterThan(0);
    expect(bytes, name).toBeLessThan(ceiling);
    expect(ms, name).toBeLessThan(budget);
    expect(this.peak, name).toBeLessThan(8 * MiB);
    expect(this.memory, name).toBeLessThan(128 * MiB);
    expect(this.active, name).toBeLessThanOrEqual(8);
    return result;
  }
}

function endpoint(id: NodeId, root: string, trace: Trace, services?: Pick<FederationServices, "openRaw">) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const key = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
  const identity = { id, key, sign: (data: Uint8Array) => sign(null, data, privateKey) };
  const policy = new ProductionPolicy();
  const originRoot = join(root, id);
  const carrier = policy.build({
    readSecretStorageState: () => ({ available: true, encrypted: true, backend: "file-key" }),
    async getOrCreateFederationIdentityKeyPair() { throw new Error("Explicit test identity"); },
  }, id, originRoot, [], pin => pin)!;
  const routes = new Map<string, NodeId>();
  const log = feeds();
  const consumedPty = vi.fn();
  const output = vi.fn();
  const resize = vi.fn();
  const inputBytes = vi.fn();
  let write: Parameters<FederationPtyService["open"]>[2];
  const attach: FederationPtyService["open"] = async (_peer, _request, send) => {
    write = send;
    return opened;
  };
  const inbox = join(originRoot, "state", "thread-inbox");
  const effects: string[] = [];
  const callers: { authenticatedOrigin: string; grants: bigint; callerNamespace?: string }[] = [];
  const changed = (effect: string) => {
    effects.push(effect);
    return { state: "dispatched" as const, result: { revision } };
  };
  let head = "head";
  const reads: Partial<OwnerQueries> = {
    gitStatus: async ({ dirId }) => ({
      snapshot: log.current, typedState: { dirId, path: "/repo", headShaShort: head, gitFlags: 1,
        ahead: 1, behind: 0, branchCount: 1, commitCount: 2, gitRev: revision },
    }),
    gitDiff: async selection => ({ items: "base" in selection && selection.base === "large"
      ? Array.from({ length: 3 }, (_, i) => ({ path: String(i), patch: "+".repeat(30000) }))
      : [{ path: "file", patch: "+" + head }] }),
    ptySnapshot: async () => ({ session: shell, screen: Buffer.alloc(0), reset: false }),
  };
  const writes: Partial<OwnerCommands> = {
    async threadCreate(_target, input) {
      effects.push("create:" + input.backend);
      return { state: "dispatched", result: { ...thread, executionMode: "default" } };
    },
    async turnStart(key, input, caller) {
      callers.push(caller);
      if (input.resources) {
        const link = trace.sessions.find(s => s.localId === id && s.peer === routes.get(C) && !s.signal.aborted)!;
        await app.resources.threadPrompt(link, caller.authenticatedOrigin, key, input.resources, input.input);
      }
      effects.push("turn:" + input.input);
      return { state: "dispatched", result: { turnId: input.input } };
    },
    async approvalDecide(_, input) { return changed(input.decision + ":" + input.expectedTurnId); },
    async gitSquashMerge(_, input) {
      if (input.expectedHead !== head || input.expectedBase !== "base") return { state: "completed", outcome: "failed" };
      effects.push("merge:" + head);
      head = "merged";
      return { state: "completed", outcome: "completed", result: { sha: head } };
    },
    async turnQueue(_, input, _caller, work) {
      effects.push("queue:" + input.input);
      return { state: "dispatched", result: { queueEntryId: work.queueEntryId! } };
    },
    async scheduleUpsert(_, input) {
      effects.push("schedule:" + input.scheduledAt);
      return { state: "dispatched", result: { actionId: "scheduled" } };
    },
    async todoWrite(_, input) { return changed("todo:" + input.title); },
    async dependencyWrite(_, input) {
      if (!("edge" in input)) throw new Error("Expected a single prerequisite edge");
      return changed("edge:" + input.edge.to.threadId);
    },
    async ptyOpen() { effects.push("open"); return { state: "dispatched", result: shell }; },
    async ptyClose() { return changed("close"); },
  };
  const db = id === "A" || id === "B" ? StateDb.open(join(root, id + ".db")) : undefined;
  const domain = db && new DomainDispatcher(id, new SqliteCommandReceiptStore(db), reads as OwnerQueries, writes as OwnerCommands);
  const app = bindApplication(policy, carrier, {
    originRoot, domain, full: () => true, capabilities: () => caps, directory: () => [],
    nativeScopes: () => grant, resourceCheckoutProtocol: () => undefined,
    routing: { local: id, next: peer => routes.get(peer), revoked: () => false,
      source: (peer, via) => routes.get(peer) === via ? caps : undefined },
    connected() {}, disconnected() {}, callbacks: () => ({ onEnvelope: () => trace.errors.push("envelope") }),
    permissions: () => ({ remoteShells: true, filePull: true, filePush: true, portForwarding: id === C || !!services }),
    services() {
      if (!services) throw new Error("Unexpected TCP");
      return services as FederationServices;
    },
    todos: async () => [], dependencies: async () => [],
    resources: { inbox, download: async () => ({ bytes: preview, name: "file", mediaType: "text/plain" }) },
    pty: () => ({ open: attach, snapshot: attach, resize, inputBytes } as unknown as FederationPtyService), output, consumedPty,
    historySearch: () => ({
      async capture() {
        const { cursor, state } = log.snapshot();
        return { snapshot: cursor, snapshotId: String(cursor.seq), length: state.length,
          at: i => ({ turnId: state[i]!, items: historySegments(event(state[i]!).items) }), indexOf: turnId => state.indexOf(turnId) };
      },
      async *index() {},
    }),
  });
  return { id, identity, carrier, routes, app, log, effects, callers, inbox, resize, inputBytes, output, consumedPty,
    emit(seq: number, bytes: Buffer) { write!(shell.sessionId, seq, bytes); },
    change(value: string) { head = value; log.append(event(value)); },
    close() { app.dispose(); db?.close(); },
  } as const;
}
type Endpoint = ReturnType<typeof endpoint>;

async function graph(services?: Pick<FederationServices, "openRaw">) {
  const root = mkdtempSync(join(tmpdir(), "pwf3-graph-"));
  const trace = new Trace();
  const path = "/v3/fed/ws";
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path });
  const sockets = new Set<WebSocket>();
  const nodes = [C, "G1", "G2", "A", "B"] as const;
  const endpoints = nodes.map(id => endpoint(id, root, trace, id === "A" ? services : undefined));
  const [phone, g1, g2, a, b] = endpoints;
  onTestFinished(async () => {
    for (const node of endpoints) node.close();
    for (const socket of sockets) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  await once(server, "listening");

  function bind(socket: WebSocket, here: Endpoint, there: Endpoint, dial: boolean) {
    sockets.add(socket);
    // Exercise the full contract independently of the deployment policy ceiling.
    const pin = { ...there.identity, scopes: there.id === C || here.id === C ? grant : 8191n };
    const ready = Promise.withResolvers<Session>();
    socket.on("message", bytes => { if (Buffer.isBuffer(bytes)) trace.bytes += bytes.length; });
    const session = bindSocket(socket, {
      ...here.carrier, identity: here.identity, role: roles[here.id], scopes: pin.scopes, receiveScopes: pin.scopes,
      pins: () => [pin],
      async handle(frame, abort, link) {
        if (trace.upload && here.id === "A" && frame.lane === 5 && frame.frameType === 2) {
          await trace.drainUpload.promise;
        }
        if (!abort.aborted && !link.signal.aborted) await here.carrier.handle(frame, abort, link);
      },
      ready(link) {
        if (dial) here.carrier.adaptClient!(link, { onEnvelope: () => trace.errors.push("envelope") });
        else here.carrier.ready!(link);
        trace.watch(link, here.id, there.id);
        ready.resolve(link);
      },
    }, dial ? pin : undefined);
    trace.sockets.set(session, socket);
    session.signal.addEventListener("abort", () => ready.reject(new Error(here.id + " handshake " + session.closeCode)));
    return { ready: ready.promise, pin };
  }

  async function link(from: Endpoint, to: Endpoint) {
    from.routes.set(to.id, to.id);
    to.routes.set(from.id, from.id);
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing port");
    const accepted = once(server, "connection");
    const socket = new WebSocket("ws://127.0.0.1:" + address.port + path, subprotocol);
    const [[remote]] = await Promise.all([accepted, once(socket, "open")]);
    const inbound = bind(remote, to, from, false);
    const outbound = bind(socket, from, to, true);
    const [client, owner] = await Promise.all([outbound.ready, inbound.ready]);
    expect([client.peerRole, owner.peerRole]).toEqual([roles[to.id], roles[from.id]]);
    for (const s of [client, owner]) expect(s.features & Pwf3CoreFeature.CORE_NATIVE).toBe(Pwf3CoreFeature.CORE_NATIVE);
    return { client, owner, pin: inbound.pin };
  }

  async function connectG2() {
    const last = await link(g1, g2);
    await link(g2, a);
    await link(g2, b);
    g2.routes.set(C, "G1");
    return last;
  }
  async function disconnectG2() {
    const links = trace.sessions.filter(s => s.localId === "G2" || s.peer === "G2");
    for (const s of links) if (s.localId === "G2") trace.sockets.get(s)!.terminate();
    await until(() => links.every(s => s.signal.aborted), "G2 disconnected");
  }
  function prefer(indirect: boolean) {
    g1.routes.set("A", indirect ? "G2" : "A");
    a.routes.set(C, indirect ? "G2" : "G1");
    for (const node of endpoints) node.app.refreshNative();
  }

  async function directory(redundant: boolean) {
    const candidates = redundant ? ["A", "B", "A", "B"] : ["A", "B"];
    g1.app.update(C, candidates.map(id => ({ id, label: id, role: "client", status: "connected", capabilities: caps })));
    g1.app.navigation(C)!["publisher"]!.flush();
    const page = ok(await phone.app.navigation("G1")!.read({
      collection_id: Pwf3CollectionId.PEER_DIRECTORY, scope_params: tuple("visible"), page_limit: 10,
    }, budget, signal));
    if (page.kind !== "Page") throw new Error("Missing peer directory");
    expect(page.items.map(item => readPeer(item).peerId).sort()).toEqual(["A", "B"]);
  }

  function bindings() {
    return endpoints.map(({ id }) => {
      let active = 0;
      let pty = 0;
      for (const s of trace.sessions) {
        if (s.localId !== id) continue;
        active += sample(s).active;
        pty += StreamRelay["routes"].get(s)?.size ?? 0;
      }
      return [active, pty];
    });
  }
  await link(phone, g1);
  await link(g1, a);
  await link(g1, b);
  phone.routes.set("A", "G1");
  phone.routes.set("B", "G1");
  b.routes.set(C, "G1");
  const middle = await connectG2();
  return { phone, a, b, g1, g2, middle, trace, bindings, directory, connectG2, disconnectG2, prefer };
}

function route(net: Graph, reverse: boolean) {
  const path = [C, "G1", "G2", "A"];
  if (reverse) path.reverse();
  return path.slice(1).map((to, i) =>
    net.trace.sessions.find(s => s.localId === path[i] && s.peer === to && !s.signal.aborted)!);
}

function idleSocket(closed: Promise<void>) {
  return { next: async () => { await closed; return { done: true, value: undefined }; } };
}

function debt(session: Session) {
  return session["mux"].credit["lanes"].get(4) ?? 0;
}

function drained(net: Graph) {
  return net.trace.sessions.every(s => !debt(s) && !s["realtimeCredit"].size && !s["heldCredit"]?.size
    && !s["mux"]["lanes"][4]!.count && !s["relaySignals"].size && !s["running"].size
    && !s["relayLifetimes"].size && !s["tcpRelays"].size && !StreamRelay["routes"].get(s)?.size
    && !s["pendingRpc"].size && !s["deliveries"].size && !s["pending"] && !s.signal.aborted);
}

// Eight equal frames, leaving 24 bytes of headroom for interruption.
const windowBytes = 512 * KiB - 24;

// A gateway can pipeline a full window, but none of its three senders may
// recycle even the first frame before the stalled reader consumes it.
it("holds routed TCP credit across both gateways while another stream completes", async () => {
  const resume = Promise.withResolvers<void>();
  const start = Promise.withResolvers<void>();
  const chunks = Array.from({ length: 19 }, (_, i) => Buffer.alloc(windowBytes / 8 - 16, i));
  const net = await graph({
    async openRaw(_peer, target) {
      const done = Promise.withResolvers<void>();
      const socket = {
        async *[Symbol.asyncIterator]() {
          if (target === "slow") {
            await start.promise;
            yield* chunks;
          } else yield Buffer.from("fast");
          await done.promise;
        },
      };
      return { socket, check() {}, close: done.resolve } as unknown as Awaited<ReturnType<FederationServices["openRaw"]>>;
    },
  });
  net.prefer(true);
  const hops = route(net, true);
  const viewer = route(net, false)[0]!;
  const received: Buffer[] = [];
  const slow = await net.phone.app.connectTcp("A", "slow", 80, async bytes => {
    await resume.promise;
    received.push(bytes);
  });
  start.resolve();
  await until(() => viewer["inbound"]["lanes"].get(4) === windowBytes, "full viewer window");
  const fast = vi.fn();
  const sibling = await net.phone.app.connectTcp("A", "fast", 80, fast);
  await until(() => fast.mock.calls.length === 1, "independent TCP");
  expect(fast).toHaveBeenCalledWith(Buffer.from("fast"));
  await sibling.close();
  await until(() => hops.every(s => StreamRelay["routes"].get(s)?.size === 1), "sibling close");
  expect(received).toHaveLength(0);
  expect(hops.map(debt)).toEqual([windowBytes, windowBytes, windowBytes]);
  expect(hops.map(s => s["mux"]["lanes"][4]!.count)).toEqual([1, 0, 0]);
  resume.resolve();
  await until(() => received.length === chunks.length && hops.every(s => !debt(s)), "TCP consumption");
  expect(Buffer.concat(received).equals(Buffer.concat(chunks))).toBe(true);
  await slow.close();
  await until(() => drained(net), "TCP retirement");
});

it("pipelines routed PTY output up to the viewer window and acknowledges only consumed payload", async () => {
  const net = await graph();
  net.prefer(true);
  const { pty } = contract(net.phone, net.a);
  await pty.open(size);
  const hops = route(net, true);
  const viewer = net.trace.sockets.get(route(net, false)[0]!)!;
  viewer.pause();
  const chunks = Array.from({ length: 19 }, (_, i) => Buffer.alloc(windowBytes / 8 - 24, i));
  chunks.forEach((bytes, i) => net.a.emit(i + 1, bytes));
  await until(() => hops.every(s => debt(s) === windowBytes), "pipelined PTY window");
  expect(net.phone.output).not.toHaveBeenCalled();
  expect(net.a.consumedPty).not.toHaveBeenCalled();
  viewer.resume();
  await until(() => net.a.consumedPty.mock.calls.length === chunks.length, "PTY consumption");
  expect(net.phone.output.mock.calls.map(call => call[2])).toEqual(chunks.map((_, i) => i + 1));
  expect(Buffer.concat(net.phone.output.mock.calls.map(call => call[3])).equals(Buffer.concat(chunks))).toBe(true);
  expect(net.a.consumedPty.mock.calls.map(call => call[4])).toEqual(chunks.map(chunk => chunk.length));
  await pty.close(terminal);
  await until(() => drained(net), "PTY retirement");
});

it("interrupts a stalled owner write on route loss before a same-hop recovery", async () => {
  const writing = Promise.withResolvers<(error?: Error) => void>();
  const closed = Promise.withResolvers<void>();
  const net = await graph({
    async openRaw() {
      const socket = {
        [Symbol.asyncIterator]: () => idleSocket(closed.promise),
        write(_bytes: Uint8Array, done: (error?: Error) => void) { writing.resolve(done); },
      };
      return { socket, check() {}, close() { closed.resolve(); } } as unknown as Awaited<ReturnType<FederationServices["openRaw"]>>;
    },
  });
  net.prefer(true);
  const hops = route(net, false);
  const interrupted = vi.fn();
  const stream = await net.phone.app.connectTcp("A", "lease", 80, vi.fn(), interrupted);
  await stream.write(Buffer.from("stalled"));
  const finish = await writing.promise;
  // Only G1 learns of the withdrawal. G2 and A must see the interruption
  // on the wire even while A is blocked inside socket.write.
  net.g1.routes.set("A", "A");
  net.g1.app.refreshNative();
  net.g1.routes.set("A", "G2");
  net.g1.app.refreshNative();
  await until(() => interrupted.mock.calls.length === 1, "viewer interruption");
  await until(() => !route(net, true)[0]!["tcpRelays"].size, "owner interruption");
  finish(new Error("closed"));
  await expect(stream.write(Buffer.of(1))).rejects.toThrow();
  await until(() => drained(net), "cancelled TCP");
  const fresh = await net.phone.app.connectTcp("A", "lease", 80, vi.fn());
  expect(hops.every(s => StreamRelay["routes"].get(s)?.size === 1)).toBe(true);
  await fresh.close();
  await until(() => drained(net), "fresh close");
});

it.each([1, 8])("cancels a stalled viewer with %i frames in flight and drops late completions", async count => {
  const resume = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<void>();
  const net = await graph({
    async openRaw() {
      const socket = {
        async *[Symbol.asyncIterator]() {
          for (let i = 0; i < count; i++) yield Buffer.alloc(64 * KiB - 16, i);
          await stop.promise;
        },
      };
      return { socket, check() {}, close: stop.resolve } as unknown as Awaited<ReturnType<FederationServices["openRaw"]>>;
    },
  });
  net.prefer(true);
  const closed = vi.fn();
  const returned = Promise.withResolvers<void>();
  const receive = vi.fn(async () => {
    await resume.promise;
    returned.resolve();
  });
  await net.phone.app.connectTcp("A", "lease", 80, receive, closed);
  const hops = route(net, true);
  const viewer = route(net, false)[0]!;
  await until(() => (viewer["inbound"]["lanes"].get(4) ?? 0) >= Math.min(count, 7) * 64 * KiB, "stalled TCP");
  // Even with a frame that would exhaust the window, interruption must
  // have room on the wire. No reader callback is required to clean up.
  net.g1.routes.delete("A");
  net.g1.app.refreshNative();
  await until(() => closed.mock.calls.length === 1, "cancel across stalled window");
  await until(() => drained(net), "release pending reader");
  resume.resolve();
  await returned.promise;
  net.prefer(true);
  await fenceRoute(net);
  await until(() => drained(net), "late completion cleanup");
  expect(closed).toHaveBeenCalledOnce();
  expect(receive).toHaveBeenCalledTimes(1);
  expect(hops.map(debt)).toEqual([0, 0, 0]);
});

it("holds TCP_OPEN and input credit through the owner write, with orderly EOF behind it", async () => {
  const opening = Promise.withResolvers<void>();
  const connected = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<() => void>();
  const writes: Buffer[] = [];
  const net = await graph({
    async openRaw() {
      opening.resolve();
      await connected.promise;
      const socket = {
        [Symbol.asyncIterator]: () => idleSocket(done.promise),
        write(bytes: Uint8Array, complete: () => void) {
          writes.push(Buffer.from(bytes));
          if (writes.length === 1) writing.resolve(complete);
          else complete();
        },
      };
      return { socket, check() {}, close: done.resolve } as unknown as Awaited<ReturnType<FederationServices["openRaw"]>>;
    },
  });
  net.prefer(true);
  const hops = route(net, false);
  const stream = await net.phone.app.connectTcp("A", "lease", 80, vi.fn());
  await opening.promise;
  const charge = net.trace.frames.find(f => f.lane === 4 && f.type === 3)!.bytes;
  const bytes = Buffer.alloc(125000, 42);
  await stream.write(bytes);
  const owner = route(net, true)[0]!;
  const total = charge + bytes.length + 32;
  await until(() => owner["inbound"]["lanes"].get(4) === total, "open and both data frames");
  // A completed independent round trip fences any premature credit.
  ok(await net.phone.app.domain("A")!.read({ tag: "git.status", selector: { dirId: "dir" } }, budget, signal));
  expect(hops.map(debt)).toEqual([total, total, total]);
  connected.resolve();
  const complete = await writing.promise;
  await until(() => hops.every(s => debt(s) === total - charge), "only open consumed");
  await stream.close();
  await until(() => owner["inbound"]["lanes"].get(4) === total - charge + 16, "EOF behind bytes");
  complete();
  await until(() => drained(net), "ordered EOF");
  expect(Buffer.concat(writes).equals(bytes)).toBe(true);
});

it("releases denied relay setup and interrupts only TCP on grant renewal", async () => {
  const stopped = Promise.withResolvers<void>();
  const net = await graph({
    async openRaw() {
      const socket = { async *[Symbol.asyncIterator]() { yield Buffer.of(1); await stopped.promise; } };
      return { socket, check() {}, close: stopped.resolve } as unknown as Awaited<ReturnType<FederationServices["openRaw"]>>;
    },
  });
  net.prefer(true);
  const closed = vi.fn();
  const receive = vi.fn(() => stopped.promise);
  const connect = () => net.phone.app.connectTcp("A", "lease", 80, receive, closed);
  net.g2.routes.delete(C);
  await expect(connect()).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  await until(() => drained(net), "denied reverse route");
  net.g2.routes.set(C, "G1");
  const { pty } = contract(net.phone, net.a);
  await pty.open(size);
  await connect();
  await until(() => receive.mock.calls.length === 1, "slow TCP");
  net.middle.pin.scopes &= ~128n;
  net.middle.owner.refresh();
  await until(() => closed.mock.calls.length === 1, "TCP grant lost");
  await expect(connect()).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  net.a.emit(1, Buffer.from("live"));
  await until(() => net.phone.output.mock.calls.length === 1, "independent PTY");
  await pty.close(terminal);
  await until(() => drained(net), "scope rejection");
});

// Retirement must fence pending socket work while preserving unrelated RPCs
// on the same authenticated gateway link.
it.each(["open", "write"])("retires only the routed TCP stream during a pending %s", async step => {
  const opening = Promise.withResolvers<void>();
  const connected = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<(error: Error) => void>();
  const closed = Promise.withResolvers<void>();
  const close = vi.fn(() => closed.resolve());
  const read = vi.fn();
  const socket = {
    async *[Symbol.asyncIterator]() {
      read();
      yield Buffer.of(1);
      await closed.promise;
    },
    write(_bytes: Uint8Array, done: (error: Error) => void) { writing.resolve(done); },
  };
  const net = await graph({
    async openRaw() {
      opening.resolve();
      await connected.promise;
      return { socket, check() {}, close } as unknown as Awaited<ReturnType<FederationServices["openRaw"]>>;
    },
  });
  net.prefer(false);
  const owner = net.trace.sessions.find(s => s.localId === "A" && s.peer === "G1")!;
  const received = vi.fn();
  const stream = await net.phone.app.connectTcp("A", "lease", 80, received);
  await opening.promise;
  if (step === "write") {
    connected.resolve();
    await until(() => received.mock.calls.length === 1, "TCP readiness");
    await stream.write(Buffer.from("pending"));
    await writing.promise;
  }
  const pending = [...owner["deliveries"]].filter(([key]) => key.startsWith("4/")).map(([, work]) => work);
  expect(pending).toHaveLength(1);
  net.prefer(true);
  if (step === "open") connected.resolve();
  else (await writing.promise)(new Error("socket closed"));
  await Promise.all(pending);
  expect(close).toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(step === "open" ? 0 : 1);
  expect(received).toHaveBeenCalledTimes(step === "open" ? 0 : 1);
  expect(owner.signal.aborted).toBe(false);
  expect(owner["tcpRelays"].size).toBe(0);
  net.prefer(false);
  const status = ok(await net.phone.app.domain("A")!.read({ tag: "git.status", selector: { dirId: "dir" } }, budget, signal));
  expect(statusHead(status)).toBe("head");
  await vi.waitFor(() => expect(net.bindings()).toEqual(Array(5).fill([0, 0])), { interval: 2 });
});

it("accounts for a misrouted B Git reply even when C has no matching RPC", async () => {
  const { trace, phone, prefer } = await graph();
  prefer(false);
  const gateway = trace.sessions.find(s => s.localId === "G1" && s.peer === C)!;
  const payload = encodeCbor(tuple(tuple([tuple("file", "+busy-B-1")])));
  gateway.send({ lane: 2, frameType: 2, streamId: 999, flags: 0, payload });
  // A following successful RPC is a receive fence on the same ordered socket.
  ok(await phone.app.domain("A")!.read({ tag: "git.status", selector: { dirId: "dir" } }, budget, signal));
  expect(trace.laneBytes.get(C + "/B/2")).toBe(16 + payload.length);
});

type Input<T> = T extends Dispatch ? Pick<T, "tag" | "target" | "typedInput"> : never;

async function command(requestId: string, input: Input<Dispatch>) {
  const request: Dispatch = {
    ...input, owner: "A", callerScope, requestId, createdAtMs: BigInt(Date.now()), payloadHash: Buffer.alloc(32),
  };
  return { ...request, payloadHash: await commandHash(request, encodeCbor) };
}

function contract(phone: Endpoint, a: Endpoint) {
  const domain = phone.app.domain("A")!;
  let id = 0;
  async function send(input: Input<Dispatch>) {
    return ok(await domain.dispatch(await command("op-" + ++id, input), budget, signal));
  }

  // The desktop adapter still supplies the link stream ID outside the
  // domain schema. Bridge it to openRaw only after native owner admission.
  const controls: FederationRemotePtyOperations = {
    async open(request) {
      const receipt = await send({ tag: "pty.open", target: { owner: "A" }, typedInput: { columns: request.cols, rows: request.rows } });
      expect(receipt.result).toEqual(shell);
      return a.app.openRaw(C, request, a.routes.get(C));
    },
    async snapshot(request) {
      const snapshot = ok(await domain.read({ tag: "pty.snapshot", selector: {
        ...terminal, lease: shell.lease, lastOutputSeq: 0n,
      } }, budget, signal));
      expect(snapshot.session).toEqual(shell);
      return a.app.openRaw(C, request, a.routes.get(C));
    },
    async close() { await send({ tag: "pty.close", target: terminal, typedInput: { lease: shell.lease } }); },
    async resize() { throw new Error("Expected raw resize"); },
    async input() { throw new Error("Expected raw input"); },
    async ack() { throw new Error("Unexpected ack"); },
  };
  const pty = phone.app.remotePty("A", () => controls);
  const topic = { owner: "A", topic: "thread", scope: thread };
  a.app.subscriptions.register(C, topic, a.log);
  const applied: string[] = [];
  const segments: number[] = [];
  const failed = vi.fn();
  const read = vi.fn(async (abort: AbortSignal) => {
    const page = ok(await phone.app.history("A")!.read({ thread, limit: 64 }, budget, abort));
    return { cursor: page.snapshot, state: page.turns.map(turn => turn.turnId) };
  });
  const view = phone.app.subscriptions.create<string[], Turn>({
    ...topic, failed, read,
    apply(state, batch) {
      for (const { turnId, items } of batch.events) {
        if (turnId === "long") segments.push(items[0].offset);
        applied.push(turnId === "long" ? turnId + items[0].offset : turnId);
        if (!state.includes(turnId)) state.push(turnId);
      }
      return state.slice(-64);
    },
  });
  return { domain, send, view, pty, applied, segments, failed, read };
}

type Graph = Awaited<ReturnType<typeof graph>>;
type Client = ReturnType<typeof contract>;
const size = { ...thread, cols: 80, rows: 24 };

it("checks each shared route once per relay refresh", () => {
  const next = vi.fn((_peer: string) => "hop");
  const sessions: Session[] = [];
  for (let peer = 0; peer < 2; peer++) {
    const left = {} as Session;
    const right = {} as Session;
    sessions.push(left, right);
    const leftBindings = new Map();
    const rightBindings = new Map();
    for (let stream = 0; stream < 2; stream++) {
      const allowed = (resolve = next) => resolve("peer-" + peer) === "hop";
      const stop = vi.fn();
      const binding = { peer: "peer-" + peer, kind: "relay.pty" as const, allowed, stop };
      leftBindings.set(stream, binding);
      rightBindings.set(stream, binding);
    }
    StreamRelay["routes"].set(left, leftBindings);
    StreamRelay["routes"].set(right, rightBindings);
  }
  const context = { next, cache: new Map<string, string | undefined>(), checked: new Set<(skip?: Session) => void>() };
  for (const session of sessions) StreamRelay.refresh(session, context);
  expect(next).toHaveBeenCalledTimes(2);
});

it("matches a route lifetime model across shared hops, restoration, grants and disconnect", async () => {
  const route = new Map([["A", "G1"], ["B", "G1"]]);
  const grants = new Set(["A", "B"]);
  const connection = new AbortController();
  const sent = vi.fn(async (_frame: unknown, consumed?: () => void) => consumed?.());
  const makeLeg = () => ({
    features: Pwf3CoreFeature.CORE_STREAM_RELAY,
    signal: connection.signal,
    streamSignal: () => connection.signal,
    discardQueuedRealtime() {}, retireRelayStream() {}, send() {}, sendStream: sent, deferRelayCredit: () => () => {},
  }) as unknown as Session;
  const left = makeLeg();
  const right = makeLeg();
  const relay = new StreamRelay({ full: () => true, direct: () => undefined, upstream: () => false, clear() {} });
  const model: { peer: string; id: number; remote: number; active: boolean }[] = [];
  const attach = (peer: string, id: number) => {
    const remote = id + 1;
    relay["bind"]({ session: left, id }, peer, "relay.pty", () => route.get(peer) === "G1" && grants.has(peer),
      new AbortController(), { session: right, id: remote });
    model.push({ peer, id, remote, active: true });
  };
  const refresh = () => {
    for (const row of model) row.active &&= !connection.signal.aborted && route.get(row.peer) === "G1" && grants.has(row.peer);
    StreamRelay.refresh(left);
    StreamRelay.refresh(right);
  };
  const check = async () => {
    for (const row of model) {
      expect(StreamRelay["routes"].get(left)?.has(row.id) ?? false).toBe(row.active);
      expect(StreamRelay["routes"].get(right)?.has(row.remote) ?? false).toBe(row.active);
      const count = sent.mock.calls.length;
      await relay.forward(left, { lane: 4, frameType: 1, flags: 0, streamId: row.id, payload: Buffer.of(1) });
      expect(sent.mock.calls.length - count).toBe(Number(row.active));
    }
  };
  attach("A", 0x40000001);
  attach("B", 0x40000003);
  await check();
  route.delete("A"); refresh(); await check();
  route.set("A", "G1"); refresh(); await check(); // The old binding stays retired on the restored hop.
  attach("A", 0x40000005); await check();
  route.set("B", "G2"); refresh(); await check();
  grants.delete("A"); refresh(); await check();
  connection.abort(); refresh(); await check();
});

it.each(["A", "G1"])("discards credit-blocked PTY data when the %s leg retires", async at => {
  const net = await graph();
  net.prefer(false);
  const { pty } = contract(net.phone, net.a);
  await pty.open(size);
  const session = net.trace.sessions.find(s => s.localId === at && s.peer === (at === "A" ? "G1" : C))!;
  const streamId = [...StreamRelay["routes"].get(session)!.keys()][0]!;
  const before = net.trace.frames.length;
  session["mux"].credit.change(4, streamId, 512 * KiB);
  net.a.emit(1, Buffer.from("queued-before-retirement"));
  await until(() => session["mux"]["lanes"][4]!.bytes > 0, "blocked PTY output");
  net.prefer(true);
  net.prefer(false);
  session["mux"].credit.change(4, streamId, -512 * KiB);
  session["flush"]();
  await until(() => net.trace.frames.slice(before).some(f => f.from === at && f.lane === 4 && f.type === 6), "PTY reset");
  expect(net.trace.frames.slice(before).filter(f => f.from === at && f.lane === 4 && f.type === 1)).toHaveLength(0);
  expect(net.phone.output).not.toHaveBeenCalled();
  expect(session.signal.aborted).toBe(false);
  await pty.open(size);
  net.a.emit(2, Buffer.from("fresh"));
  await until(() => net.phone.output.mock.calls.length === 1, "fresh PTY output");
});

it("discards credit-blocked forwarded TCP data without closing the gateway link", async () => {
  const output = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const net = await graph({
    async openRaw() {
      return {
        socket: {
          async *[Symbol.asyncIterator]() {
            await output.promise;
            yield Buffer.from("stale-tcp");
            await closed.promise;
          },
          write(_bytes: Uint8Array, done: (error?: Error) => void) { done(); },
        },
        check() {},
        close() { closed.resolve(); },
      } as unknown as Awaited<ReturnType<FederationServices["openRaw"]>>;
    },
  });
  net.prefer(false);
  const received = vi.fn();
  await net.phone.app.connectTcp("A", "lease", 80, received);
  const session = net.trace.sessions.find(s => s.localId === "G1" && s.peer === C)!;
  await until(() => !!StreamRelay["routes"].get(session)?.size, "TCP relay binding");
  const streamId = [...StreamRelay["routes"].get(session)!.keys()][0]!;
  session["mux"].credit.change(4, streamId, 512 * KiB);
  const before = net.trace.frames.length;
  output.resolve();
  await until(() => session["mux"]["lanes"][4]!.bytes > 0, "blocked TCP output");
  net.prefer(true);
  net.prefer(false);
  session["mux"].credit.change(4, streamId, -512 * KiB);
  session["flush"]();
  await until(() => net.trace.frames.slice(before).some(f => f.from === "G1" && f.lane === 4 && f.type === 5), "TCP close");
  expect(net.trace.frames.slice(before).filter(f => f.from === "G1" && f.lane === 4 && f.type === 4)).toHaveLength(0);
  expect(received).not.toHaveBeenCalled();
  expect(session.signal.aborted).toBe(false);
  const status = ok(await net.phone.app.domain("A")!.read({ tag: "git.status", selector: { dirId: "dir" } }, budget, signal));
  expect(statusHead(status)).toBe("head");
});

async function pendingTurn(net: Graph, client: Client, indirect: boolean, id: string, ref?: ResourceRef) {
  const { trace, a } = net;
  const block = trace.holdReply(indirect ? "G2" : "G1");
  const request = await command(id, { tag: "turn.start", target: thread, typedInput: {
    input: id, queuePolicy: "reject", ...(ref && { resources: [ref] }),
  } });
  const pending = client.domain.dispatch(request, budget, signal);
  await until(block.sent, "accepted mutation response");
  expect(a.effects).toContain("turn:" + id);
  expect(a.callers.at(-1)).toMatchObject({ authenticatedOrigin: C, callerNamespace: callerScope, grants: grant });
  const hops = trace.hops.filter(h => h.trace === id);
  expect(hops.map(h => h.to)).toEqual(indirect ? ["G1", "G2", "A"] : ["G1", "A"]);
  let left = budget;
  for (const [index, hop] of hops.entries()) {
    expect(hop.path).toEqual([C, "G1", "G2"].slice(0, index + 1));
    expect(hop.mask).toBe(grant);
    expect(hop.budget).toBeGreaterThan(0);
    expect(hop.budget).toBeLessThanOrEqual(left);
    left = hop.budget;
  }
  return async () => {
    block.release();
    expect(await pending).toMatchObject({ ok: false });
    const response = await client.domain.receipt({
      tag: "turn.start", target: thread, owner: "A", requestId: id, callerScope,
    }, budget, signal);
    const receipt = ok(response);
    expect(receipt).toMatchObject({ state: "dispatched", result: { turnId: id } });
    expect(ok(await client.domain.dispatch(request, budget, signal))).toEqual(receipt);
    expect(a.effects.filter(effect => effect === "turn:" + id)).toHaveLength(1);
  };
}

// G1 has its own interests. B reuses the same thread and terminal IDs as A.
// Every unrelated payload carries a marker, including both Git responses.
async function busyOwner({ g1, b, trace }: Graph) {
  const topic = { owner: "B", topic: "thread", scope: thread };
  b.app.subscriptions.register("G1", topic, b.log);
  const view = g1.app.subscriptions.create<string[], Turn>({
    ...topic, read: async () => b.log.snapshot(), failed: () => trace.errors.push("B feed interrupted"),
    apply: (_, batch) => batch.events.map(turn => turn.turnId),
  });
  const pty = g1.app.remotePty("B", () => ({
    open: request => b.app.openRaw("G1", request), async close() {}, async resize() {}, async ack() {}, async input() {},
  }));
  await view.resume();
  await pty.open(size);
  const domain = g1.app.domain("B")!;
  let stop = false;
  let rounds = 0;
  const work = (async () => {
    while (!stop) {
      const value = "busy-B-" + (rounds + 1);
      b.change(value);
      b.emit(rounds + 1, Buffer.from(value));
      const status = ok(await domain.read({ tag: "git.status", selector: { dirId: "dir" } }, budget, signal));
      const diff = ok(await domain.read({ tag: "git.diff", selector: { dirId: "dir", base: "base", head: value } }, budget, signal));
      if (!("items" in diff) || statusHead(status) !== value || diff.items[0]?.patch !== "+" + value) throw new Error("B Git mismatch");
      rounds++;
      await delay(5);
    }
  })().catch(error => { if (!stop) trace.errors.push(String(error)); });
  onTestFinished(() => { stop = true; });
  await until(() => rounds > 0 && !!view.cursor?.seq && g1.output.mock.calls.length > 0, "B traffic");
  return async () => {
    stop = true;
    await work;
    expect(rounds).toBeGreaterThan(1);
    await until(() => view.cursor?.seq === BigInt(rounds) && g1.output.mock.calls.length === rounds, "B drained");
    expect(view.current?.state).toEqual(["busy-B-" + rounds]);
    expect(g1.output).toHaveBeenCalledTimes(rounds);
    view.suspend();
    await pty.close(terminal);
  };
}

async function features({ a, phone }: Graph, { domain, send }: Client) {
  const status = () => domain.read({ tag: "git.status", selector: { dirId: "dir" } }, budget, signal);
  const head = statusHead(ok(await status()))!;
  const diff = ok(await domain.read({ tag: "git.diff", selector: { dirId: "dir", base: "base", head } }, budget, signal));
  if (!("items" in diff)) throw Error("Expected directory diff");
  expect(diff.items).toEqual([{ path: "file", patch: "+head" }]);
  const squash = (expectedHead: string) => send({
    tag: "git.squashMerge", target: { repository: "repo", pr: 1 }, typedInput: { expectedBase: "base", expectedHead, strategy: "squash" },
  });
  expect(await squash("stale")).toMatchObject({ outcome: "failed" });
  expect(statusHead(ok(await status()))).toBe(head);
  expect(await squash(head)).toMatchObject({ outcome: "completed", result: { sha: "merged" } });
  expect(statusHead(ok(await status()))).toBe("merged");
  await send({ tag: "approval.decide", target: thread, typedInput: { expectedTurnId: "first", requestId: "review", decision: "approve" } });
  const queued = await send({ tag: "turn.queue", target: thread, typedInput: { input: "queued" } });
  expect(queued.result).toEqual({ queueEntryId: expect.any(String) });
  await send({ tag: "schedule.upsert", target: thread, typedInput: { scheduledAt: 1000n, target: { kind: "thread", input: "later" } } });
  await send({ tag: "todo.write", target, typedInput: { itemId: "todo", title: "check", status: "open", revision } });
  await send({ tag: "dependency.write", target: thread, typedInput: { action: "upsert", revision,
    edge: { id: "edge", mode: "all", onFailure: "wait", from: thread, to: { ...thread, threadId: "child" } } } });
  expect(a.effects.slice(-6)).toEqual(["merge:head", "approve:first", "queue:queued", "schedule:1000", "todo:check", "edge:child"]);
  const { resources } = phone.app;
  const { ref } = await resources.prepare("A", { direction: "download", purpose: "preview", target, selector: { path: "/repo/file" } });
  expect(await resources.download(ref)).toEqual(preview);
  expect(await resources.commit(ref)).toEqual(ref);
}

async function transfer({ phone, a, trace }: Graph, { domain, view }: Client, viaG2 = false) {
  // Hold consumption at the owner until foreground traffic completes.
  // A fast loopback upload otherwise races the RPC on an idle host.
  const bytes = Buffer.alloc(8 * MiB, 0xff);
  bytes.writeUInt32BE(123);
  const { resources } = phone.app;
  const { ref } = await resources.prepare("A", { direction: "upload", target, purpose: "threadFile",
    length: BigInt(bytes.length), name: "file.bin", mediaType: "application/octet-stream",
    requestedLifetime: 600000n, digest: createHash("sha256").update(bytes).digest() });
  const start = trace.frames.length;
  trace.upload = bytes;
  const upload = resources.upload(ref, bytes);
  const prior = phone.output.mock.calls.length;
  let statusReceived = 0;
  const concurrent = async () => {
    const windowBytes = 24 * (256 * KiB - 24);
    await until(() => trace.raw.get("A") === windowBytes, "full bulk window at owner");
    a.log.append(event("upload"));
    for (let i = 0; i < 16; i++) a.emit(10 + i, Buffer.alloc(32 * KiB, i));
    ok(await domain.read({ tag: "git.status", selector: { dirId: "dir" } }, budget, signal));
    // Only completion of this specific RPC proves foreground progress.
    statusReceived = trace.frames.length;
    await until(() => phone.output.mock.calls.length === prior + 16 && view.cursor?.seq === a.log.current.seq, "foreground lanes");
    expect(trace.raw.get("A")).toBe(windowBytes);
  };
  await Promise.all([upload, concurrent().finally(trace.drainUpload.resolve)]);
  trace.upload = undefined;
  const hops = viaG2 ? ["G1", "G2", "A"] : ["G1", "A"];
  expect(trace.raw).toEqual(new Map(hops.map(hop => [hop, bytes.length])));
  const frames = trace.frames.slice(start).filter(f => f.to === C || f.from === C);
  const bulk = frames.map(f => f.lane === 5 && f.type === 2);
  const during = frames.slice(bulk.indexOf(true), bulk.lastIndexOf(true));
  expect(trace.frames.slice(statusReceived).some(f => f.from === C && f.lane === 5 && f.type === 2),
    "git.status must complete before the final upload chunk").toBe(true);
  for (const lane of [3, 4]) expect(during.some(f => f.to === C && f.lane === lane && f.type === 1), "lane " + lane).toBe(true);
  expect((await resources.status(ref)).verifiedOffset).toBe(BigInt(bytes.length));
  expect(await resources.commit(ref)).toEqual(ref);
  const [folder] = readdirSync(a.inbox);
  expect(readFileSync(join(a.inbox, folder, "file.bin")).equals(bytes)).toBe(true);
  return ref;
}

async function longTurn({ trace, a }: Graph, { view, segments }: Client) {
  let offset = 0;
  const text = "x".repeat(8 * KiB);
  for (const count of [8, 16, 32]) {
    const start = trace.frames.length;
    for (let i = 0; i < count; i++) {
      const delta = event("long", text);
      delta.items[0].offset = offset;
      offset += text.length;
      a.log.append(delta);
      if (i % 8 === 7) await until(() => view.cursor?.seq === a.log.current.seq, "long turn");
    }
    const events = trace.frames.slice(start).filter(f => f.to === C && f.lane === 3 && f.type === 1);
    expect(events).toHaveLength(count);
    expect(segments).toEqual(Array.from({ length: offset / text.length }, (_, i) => i * text.length));
    expect(events.reduce((sum, f) => sum + f.bytes, 0)).toBeLessThan(count * (text.length + 256));
    expect(view.current).toEqual(a.log.snapshot());
  }
}

it.each([true, false])("keeps foreground traffic moving on a fixed path (via G2 %s)", async viaG2 => {
  // The failure scenario switches both preference orders to G1 → A at
  // reconnect. Measure each steady path separately, in the opposite order.
  const net = await graph();
  const { phone, a, trace, bindings } = net;
  net.prefer(viaG2);
  const stop = await busyOwner(net);
  await net.directory(true);
  const client = contract(phone, a);
  await client.view.resume();
  await client.pty.open(size);
  await until(() => a.log["listeners"].size === 1, "subscription ready");
  const path = viaG2 ? "G1-G2-A" : "G1-A";
  const start = trace.frames.length;
  await trace.measure(path + " long turn", 2 * MiB, () => longTurn(net, client));
  const events = trace.frames.slice(start).filter(f => f.from === "A" && f.lane === 3 && f.type === 1);
  expect(events).toHaveLength(56);
  expect(events.every(f => f.to === (viaG2 ? "G2" : "G1"))).toBe(true);
  await trace.measure(path + " PTY/file", 7 * MiB, () => transfer(net, client, viaG2));
  await client.pty.close(terminal);
  client.view.suspend();
  await stop();
  await vi.waitFor(() => expect(bindings()).toEqual(Array(5).fill([0, 0])), { interval: 2 });
  expect(client.failed).not.toHaveBeenCalled();
  expect(trace.errors).toEqual([]);
});

it.each([false, true])("keeps a single owner through gateway loss (indirect first %s)", async indirect => {
  const net = await graph();
  const { trace, phone, a, bindings, prefer } = net;
  const stop = await busyOwner(net);
  // Rows are C, G1, G2, A, B. Columns count subscription and PTY legs.
  const idle = [[0, 0], [1, 0], [0, 0], [0, 0], [1, 0]];
  const live = (via: boolean) => [[1, 1], [3, 2], via ? [2, 2] : [0, 0], [1, 1], [1, 0]];
  prefer(indirect);
  const client = contract(phone, a);
  const { pty, view } = client;
  await trace.measure("cold", 128 * KiB, async () => {
    await net.directory(true);
    const created = await client.send({ tag: "thread.create", target: { owner: "A" }, typedInput: { backend: "codex" } });
    expect(created.result).toEqual({ ...thread, executionMode: "default" });
    await view.resume();
    await pty.open(size);
    await pty.resize({ ...terminal, cols: 120, rows: 30 });
    await until(() => a.resize.mock.calls.length > 0, "resize");
    expect(a.resize).toHaveBeenCalledWith(C, { ...terminal, cols: 120, rows: 30 });
    a.log.append(event("live"));
    a.emit(1, Buffer.from("live"));
    await until(() => view.cursor?.seq === 1n && phone.output.mock.calls.length === 1, "live streams");
    expect(trace.checkpoint("before", bindings())).toEqual(live(indirect));
  });
  const recover = await pendingTurn(net, client, indirect, "first");
  if (!indirect) {
    prefer(true);
    a.emit(2, Buffer.from("stale"));
  }
  await net.disconnectG2();
  prefer(false);
  // Returning to the same hop used to revive the idle, retired PTY.
  a.emit(3, Buffer.from("retired"));
  await recover();
  await until(() => client.failed.mock.calls.length > 0, "subscription interruption");
  expect(phone.output).toHaveBeenCalledTimes(1);
  await net.directory(false);
  expect(trace.checkpoint("disconnected", bindings())).toEqual(idle);
  a.log.append(event("offline"));
  const last = await trace.measure("reconnect", 128 * KiB, async () => {
    const link = await net.connectG2();
    prefer(false);
    await view.resume();
    await pty.snapshot!(terminal);
    await until(() => view.cursor?.seq === 2n, "resume");
    expect(view.current).toEqual(a.log.snapshot());
    await net.directory(true);
    expect(trace.checkpoint("restored", bindings())).toEqual(live(false));
    return link;
  });
  await features(net, client);
  await trace.measure("long turn", 2 * MiB, () => longTurn(net, client));
  const ref = await trace.measure("PTY/file", 7 * MiB, () => transfer(net, client));

  await pty.close(terminal);
  view.suspend();
  await vi.waitFor(() => expect(bindings()).toEqual(idle), { interval: 2 });
  prefer(true);
  for (let i = 0; i < 17; i++) a.log.append(event("gap-" + i));
  const reads = client.read.mock.calls.length;
  await view.resume();
  await pty.snapshot!(terminal);
  await until(() => view.cursor?.seq === a.log.current.seq && a.log["listeners"].size === 1, "expired replay snapshot");
  expect(client.read).toHaveBeenCalledTimes(reads + 1);
  expect(view.current).toEqual(a.log.snapshot());
  expect(bindings()).toEqual(live(true));
  const retry = await pendingTurn(net, client, true, "attached", ref);
  // The G2 <- A socket now holds both the reply and an in-progress
  // replay. Neither can advance C's cursor after we cut this link.
  const prior = view.cursor;
  view.suspend();
  await until(() => !a.log["listeners"].size, "publisher detached");
  a.log.append(event("replay"));
  const before = trace.frames.length;
  await view.resume();
  await until(() => trace.frames.slice(before).some(f => f.from === "A" && f.to === "G2" && f.lane === 3 && f.type === 1),
    "replay in flight");
  expect(view.cursor).toEqual(prior);
  expect(trace.checkpoint("replaying", bindings())).toEqual(live(true));
  last.pin.scopes &= ~32n;
  last.owner.refresh();
  await until(() => !(last.client.peerReceiveScopes & 32n), "GRANT_RENEW");
  const denied = await client.domain.dispatch(await command("denied", {
    tag: "git.squashMerge", target: { repository: "repo", pr: 1 },
    typedInput: { expectedHead: "merged", expectedBase: "base", strategy: "squash" },
  }), budget, signal);
  expect(denied).toMatchObject({ ok: false, error: { code: E.ERR_SCOPE_DENIED } });
  expect(a.effects).not.toContain("merge:merged");
  await net.disconnectG2();
  prefer(false);
  await retry();
  expect(view.cursor).toEqual(prior);
  await vi.waitFor(() => expect(bindings()).toEqual(idle), { interval: 2 });
  await view.resume();
  await pty.snapshot!(terminal);
  a.log.append(event("final"));
  await until(() => view.cursor?.seq === a.log.current.seq, "final event");
  expect(view.current).toEqual(a.log.snapshot());
  expect(client.applied.slice(-2)).toEqual(["replay", "final"]);
  expect(new Set(client.applied).size).toBe(client.applied.length);
  await pty.close(terminal);
  view.suspend();
  await stop();
  await vi.waitFor(() => expect(bindings()).toEqual(Array(5).fill([0, 0])), { interval: 2 });
  expect(a.effects.filter(effect => effect.startsWith("turn:"))).toEqual(["turn:first", "turn:attached"]);
  expect(trace.errors).toEqual([]);
  expect(trace.frames.filter(f => f.method === "federation.envelope")).toEqual([]);
  // Account even for late data that would be silently dropped by C's
  // subscription or terminal demultiplexer before reaching an application.
  const received = trace.frames.filter(f => f.to === C && f.type === 1);
  expect(received.filter(f => f.lane === 3)).toHaveLength(client.applied.length);
  expect(received.filter(f => f.lane === 4)).toHaveLength(phone.output.mock.calls.length);
  expect(phone.output.mock.calls.map(([, , seq]) => seq)).toEqual([1, ...Array.from({ length: 16 }, (_, i) => 10 + i)]);
  trace.checkpoint("detached", bindings());
  for (const [lane, type] of [[1, 10], [3, 5], [4, 6]]) {
    expect(trace.frames.some(f => f.lane === lane && f.type === type)).toBe(true);
  }
});

async function fenceRoute(net: Graph) {
  const status = ok(await net.phone.app.domain("A")!.read({ tag: "git.status", selector: { dirId: "dir" } }, budget, signal));
  expect(statusHead(status)).toBe("head");
  expect(net.trace.sessions.every(s => !s.signal.aborted)).toBe(true);
}

it("keeps cancellation readable across five stalled TCP relays", async () => {
  const start = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const net = await graph({
    async openRaw() {
      const stop = Promise.withResolvers<void>();
      const socket = {
        async *[Symbol.asyncIterator]() {
          await start.promise;
          for (let i = 0; i < 8; i++) yield Buffer.alloc(64 * KiB - 16, i);
          await stop.promise;
        },
      };
      return { socket, check() {}, close: stop.resolve } as unknown as Awaited<ReturnType<FederationServices["openRaw"]>>;
    },
  });
  net.prefer(true);
  const closed = vi.fn();
  await Promise.all(Array.from({ length: 5 }, (_, i) =>
    net.phone.app.connectTcp("A", "slow" + i, 80, () => resume.promise, closed)));
  const viewer = route(net, false)[0]!;
  const hops = route(net, true);
  start.resolve();
  try {
    await until(() => viewer["pending"] >= 31 * 64 * KiB, "aggregate stall");
    // The ordinary RPC crosses the high watermark. Its completion must
    // reopen the carrier even though the relay readers are still blocked.
    const diff = ok(await net.phone.app.domain("A")!.read({
      tag: "git.diff", selector: { dirId: "dir", base: "large", head: "head" },
    }, budget, signal));
    if (!("items" in diff)) throw Error("Expected directory diff");
    expect(diff.items).toHaveLength(3);
    await until(() => viewer["pending"] === 31 * 64 * KiB, "ordinary response consumed");
    expect(viewer["paused"]).toBe(false);
    await fenceRoute(net);
    expect(hops.map(debt)).toEqual(Array(3).fill(31 * 64 * KiB));
    net.g1.routes.delete("A");
    net.g1.app.refreshNative();
    await until(() => closed.mock.calls.length === 5 && drained(net), "all cancellations");
  } finally {
    resume.resolve();
  }
});

it("credits routed PTY resize and input only at each owner consumption boundary", async () => {
  const net = await graph();
  net.prefer(true);
  const { pty } = contract(net.phone, net.a);
  await pty.open(size);
  const hops = route(net, false);
  const owner = route(net, true)[0]!;
  const resize = Promise.withResolvers<void>();
  const input = Promise.withResolvers<void>();
  const handle = owner["options"].handle.bind(owner["options"]);
  const hook = vi.spyOn(owner["options"], "handle").mockImplementation(async (frame, abort, session) => {
    if (frame.lane === 4) await (frame.frameType === 2 ? resize.promise : input.promise);
    await handle(frame, abort, session);
  });
  try {
    await pty.resize({ ...terminal, cols: 120, rows: 30 });
    await pty.input({ ...terminal, dataBase64: Buffer.from("abc").toString("base64") });
    await until(() => owner["inbound"]["lanes"].get(4) === 20 + 19, "resize and input at owner");
    await fenceRoute(net);
    expect(hops.map(debt)).toEqual([39, 39, 39]);
    expect(net.a.resize).not.toHaveBeenCalled();
    resize.resolve();
    await until(() => hops.every(s => debt(s) === 19), "resize consumed");
    expect(net.a.resize).toHaveBeenCalledOnce();
    expect(net.a.inputBytes).not.toHaveBeenCalled();
    input.resolve();
    await until(() => hops.every(s => !debt(s)), "input consumed");
    expect(net.a.inputBytes).toHaveBeenCalledOnce();
  } finally {
    resize.resolve();
    input.resolve();
    hook.mockRestore();
  }
  await pty.close(terminal);
  await until(() => drained(net), "PTY cleanup");
});

it("refunds once when downstream credit beats forwarding carrier completion", async () => {
  const start = Promise.withResolvers<void>();
  const end = Promise.withResolvers<void>();
  const net = await graph({
    async openRaw() {
      const socket = {
        async *[Symbol.asyncIterator]() {
          await start.promise;
          yield Buffer.of(1);
          await end.promise;
        },
      };
      return { socket, check() {}, close: end.resolve } as unknown as Awaited<ReturnType<FederationServices["openRaw"]>>;
    },
  });
  net.prefer(true);
  const hops = route(net, true);
  const receive = vi.fn();
  const stream = await net.phone.app.connectTcp("A", "lease", 80, receive);
  await until(() => route(net, false).every(s => !debt(s)), "open consumed");
  const port = hops[2]!["port"];
  const write = port.write.bind(port);
  const held = Promise.withResolvers<() => void>();
  vi.spyOn(port, "write").mockImplementationOnce((bytes, complete) => write(bytes, () => held.resolve(complete)));
  start.resolve();
  const release = await held.promise;
  await until(() => receive.mock.calls.length === 1 && !debt(hops[2]!), "early downstream credit");
  expect(hops.map(debt)).toEqual([17, 17, 0]);
  release();
  await until(() => hops.every(s => !debt(s)), "upstream refund");
  await fenceRoute(net);
  expect(net.trace.sessions.every(s => !s["heldCredit"].size)).toBe(true);
  expect(hops.map(debt)).toEqual([0, 0, 0]);
  await stream.close();
  await until(() => drained(net), "early receipt cleanup");
});

it.each([
  { length: 1, reset: true },
  { length: 1024 * KiB, reset: true },
  { length: 1, reset: false },
])("distinguishes viewer socket reset=$reset from EOF after $length bytes", async ({ length, reset }) => {
  const done = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<() => void>();
  const net = await graph({
    async openRaw() {
      const socket = {
        [Symbol.asyncIterator]: () => idleSocket(done.promise),
        write(_bytes: Uint8Array, complete: () => void) { writing.resolve(complete); },
      };
      return { socket, check() {}, close: done.resolve } as unknown as Awaited<ReturnType<FederationServices["openRaw"]>>;
    },
  });
  net.prefer(true);
  const forwarder = new FederationServiceForwarder();
  onTestFinished(() => forwarder.dispose());
  const view = await forwarder.connect(1, {
    backend: "codex", threadId: "fixture", ownerInstanceId: "A", ownerSessionId: "session", serviceId: "service",
    name: "test", protocol: "tcp", address: "127.0.0.1", port: 80, description: "", createdAt: 1, expiresAt: Date.now() + 60000,
  }, { request: async <T>() => ({ leaseId: "lease" }) as T }, {
    openTcp: (...args) => net.phone.app.connectTcp("A", ...args),
  });
  const client = createConnection(view.localPort, "127.0.0.1");
  client.on("error", () => {});
  onTestFinished(() => { client.destroy(); });
  client.write(Buffer.alloc(length));
  const complete = await writing.promise;
  const source = route(net, false)[0]!;
  if (length > 1) await until(() => source["mux"]["lanes"][4]!.count === 1, "waiting for stream credit");
  const forward = forwarder["forwards"].get(view.forwardId)!;
  const [socket] = forward.sockets;
  try {
    if (reset) {
      socket!.destroy(new Error("viewer reset"));
      await until(() => !forward.sockets.size && drained(net), "reset while owner write stalled");
    } else {
      client.end();
      const owner = route(net, true)[0]!;
      await until(() => owner["inbound"]["lanes"].get(4) === 17 + 16, "ordered EOF at owner");
      expect(owner["tcpRelays"].size).toBe(1);
    }
    await fenceRoute(net);
  } finally {
    complete();
  }
  await until(() => drained(net), "viewer socket cleanup");
});
