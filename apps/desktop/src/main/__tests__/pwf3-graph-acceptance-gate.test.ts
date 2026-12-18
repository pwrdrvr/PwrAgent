import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { expect, it, onTestFinished, vi } from "vitest";
import { body, record } from "@pwragent/federation/pwf3-navigation/wire";
import { encodeCbor } from "@pwragent/federation/pwf3/cbor";
import type { Pwf3Frame } from "@pwragent/federation/pwf3/codec";
import { ReplayLog } from "@pwragent/federation/pwf3-transport/replay-log";
import type { Session } from "@pwragent/federation/pwf3-transport/session";
import { bindSocket, subprotocol } from "@pwragent/federation/pwf3-transport/ws-carrier";
import { commandHash } from "@pwragent/owner-core/pwf3-command-receipts";
import { SqliteCommandReceiptStore } from "@pwragent/sqlite-storage/pwf3-command-receipt-store";
import { StateDb } from "@pwragent/sqlite-storage/state-db";
import type { FederationCapability } from "@pwragent/shared/contracts/federation";
import { Pwf3CoreFeature, WireErrorCode as E, type Pwf3IpcResult } from "@pwragent/shared/contracts/pwf3";
import { PeerRole, type Dispatch, type ResourceRef } from "@pwragent/shared/contracts/pwf3-registry";
import { DomainDispatcher, type OwnerCommands, type OwnerQueries } from "../app-server/pwf3-domain-dispatch";
import type { FederationPtyService, FederationRemotePtyOperations } from "../federation/federation-pty-service";
import { bindApplication } from "../federation/pwf3-application";
import { ProductionPolicy } from "../federation/pwf3-production-policy";
import { StreamRelay } from "../federation/pwf3-stream-relay";

const C = "device-C";
const roles = { [C]: PeerRole.client, G1: PeerRole.dual, G2: PeerRole.dual, A: PeerRole.owner, B: PeerRole.owner };
type NodeId = keyof typeof roles;
const thread = { backend: "codex", threadId: "t" } as const;
const target = { kind: "thread", thread } as const;
const callerScope = "phone:" + C;
const signal = new AbortController().signal;
const budget = 3000;
const grant = 895n; // navigation, detail, commands, Git, PTY and resources
const revision = Buffer.alloc(16, 1);
const preview = Buffer.from("preview");
const shell = { sessionId: "shell", lease: "lease", columns: 80, rows: 24, outputSeq: 0n };
const opened = { sessionId: shell.sessionId, status: "running", cwd: "/", shell: "sh" } as const;
const terminal = { sessionId: shell.sessionId };
const caps: FederationCapability[] = ["thread_navigation", "thread_detail", "turn_control", "gateway_relay",
  "remote_pty", "turn_input_blobs", "file_pull"];
const KiB = 1024;
const MiB = 1024 * KiB;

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
  return new ReplayLog<Turn, string[]>([], (state, turn) => [...state.slice(-63), turn.turnId], 16, 9n);
}

type Hop = { method: string; trace: string; path: string[]; to: string; mask: bigint; budget: number };
type Wire = { from: string; to: string; lane: number; type: number; bytes: number; method?: string };

// Sample the actual session queues and credit ledgers, including both ends of
// each link. Keep this white-box probe here rather than exporting test APIs.
function sample(session: Session) {
  const mux = session["mux"];
  const feeds = session["subscriptions"];
  return {
    active: feeds["published"].size + feeds["watched"].size,
    retained: session["pending"] + mux["lanes"].reduce((sum, lane) => sum + lane.bytes, 0),
    queue: Math.max(...mux["lanes"].map(lane => lane.bytes)),
    stream: Math.max(0, ...mux.credit["streams"].values()),
    outstanding: 4 * MiB - mux.credit.available,
  };
}



class Trace {
  readonly sessions: Session[] = [];
  readonly frames: Wire[] = [];
  readonly hops: Hop[] = [];
  readonly sockets = new Map<Session, WebSocket>();
  readonly errors: string[] = [];
  readonly raw = new Map<string, number>();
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
      if (s.queue > 4 * MiB || s.stream > 512 * KiB || s.outstanding > 4 * MiB) this.errors.push("credit/queue");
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
    session.observeFrames({
      selected() {}, received() {},
      sent: (lane, type, bytes, method) => {
        this.frames.push({ from, to, lane, type, bytes, method });
        if (bytes > 16 + ([0, 64, 256, 64, 64, 256][lane] * KiB)) this.errors.push("frame ceiling");
        this.sample();
      },
    });
  }

  async receive(session: Session, frame: Pwf3Frame) {
    const { lane, frameType: type, payload } = frame;
    const to = session.localId;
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
        this.hops.push({ method, trace: String(fields.get(4)), path, to, mask, budget: lane === 2 ? Number(fields.get(2)) : 0 });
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

function endpoint(id: NodeId, root: string, trace: Trace) {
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
  const output = vi.fn();
  const resize = vi.fn();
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
    gitDiff: async () => ({ items: [{ path: "file", patch: "+" + head }] }),
    ptySnapshot: async () => ({ session: shell, screen: Buffer.alloc(0), reset: false }),
  };
  const writes: Partial<OwnerCommands> = {
    async threadCreate(_target, input) {
      effects.push("create:" + input.backend);
      return { state: "dispatched", result: thread };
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
    async dependencyWrite(_, input) { return changed("edge:" + input.edge.to.threadId); },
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
    permissions: () => ({ remoteShells: true, filePull: true, filePush: true, portForwarding: false }),
    services() { throw new Error("Unexpected TCP"); }, todos: async () => [], dependencies: async () => [],
    async commit() { throw new Error("Legacy blob"); },
    resources: { inbox, download: async () => ({ bytes: preview, name: "file", mediaType: "text/plain" }) },
    pty: () => ({ open: attach, snapshot: attach, resize } as unknown as FederationPtyService), output,
    historySearch: () => ({
      async capture() {
        const { cursor, state } = log.snapshot();
        return { snapshot: cursor, snapshotId: String(cursor.seq), length: state.length,
          at: i => event(state[i]!), indexOf: turnId => state.indexOf(turnId) };
      },
      async *index() {},
    }),
  });
  return { id, identity, carrier, routes, app, log, effects, callers, inbox, resize, output,
    emit(seq: number, bytes: Buffer) { write!(shell.sessionId, seq, bytes); },
    change(value: string) { head = value; log.append(event(value)); },
    close() { app.dispose(); db?.close(); },
  };
}
type Endpoint = ReturnType<typeof endpoint>;

async function graph() {
  const root = mkdtempSync(join(tmpdir(), "pwf3-graph-"));
  const trace = new Trace();
  const path = "/v3/fed/ws";
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, path });
  const sockets = new Set<WebSocket>();
  const nodes = [C, "G1", "G2", "A", "B"] as const;
  const endpoints = nodes.map(id => endpoint(id, root, trace));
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
    const pin = { ...there.identity, scopes: there.id === C || here.id === C ? grant : 8191n };
    const ready = Promise.withResolvers<Session>();
    socket.on("message", bytes => { if (Buffer.isBuffer(bytes)) trace.bytes += bytes.length; });
    const session = bindSocket(socket, {
      ...here.carrier, identity: here.identity, role: roles[here.id], scopes: pin.scopes, receiveScopes: pin.scopes,
      pins: () => [pin],
      async handle(frame, abort, link) {
        await trace.receive(link, frame);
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
    await link(g1, g2);
    const last = await link(g2, a);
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
  const last = await connectG2();
  return { phone, a, b, g1, trace, last, bindings, connectG2, disconnectG2, prefer };
}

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
  const failed = vi.fn();
  const read = vi.fn(async (abort: AbortSignal) => {
    const page = ok(await phone.app.history("A")!.read({ thread, limit: 64 }, budget, abort));
    return { cursor: page.snapshot, state: page.turns.map(turn => turn.turnId) };
  });
  const view = phone.app.subscriptions.create<string[], Turn>({
    ...topic, failed, read,
    apply(state, batch) {
      const ids = batch.events.map(turn => turn.turnId);
      applied.push(...ids);
      return state.concat(ids).slice(-64);
    },
  });
  return { domain, send, view, pty, applied, failed, read };
}

type Graph = Awaited<ReturnType<typeof graph>>;
type Client = ReturnType<typeof contract>;
const size = { ...thread, cols: 80, rows: 24 };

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

it.each([false, true])("keeps a single owner through gateway loss (indirect first %s)", async indirect => {
  const net = await graph();
  const { trace, phone, a, bindings, prefer } = net;
  prefer(indirect);
  const client = contract(phone, a);
  const { pty, view } = client;
  await trace.measure("cold", 128 * KiB, async () => {
    const created = await client.send({ tag: "thread.create", target: { owner: "A" }, typedInput: { backend: "codex" } });
    expect(created.result).toEqual(thread);
    await view.resume();
    await pty.open(size);
    await pty.resize({ ...terminal, cols: 120, rows: 30 });
    await until(() => a.resize.mock.calls.length > 0, "resize");
    expect(a.resize).toHaveBeenCalledWith(C, { ...terminal, cols: 120, rows: 30 });
    a.log.append(event("live"));
    a.emit(1, Buffer.from("live"));
    await until(() => view.cursor?.seq === 1n && phone.output.mock.calls.length === 1, "live streams");
    expect(bindings()).toEqual([[1, 1], [2, 2], indirect ? [2, 2] : [0, 0], [1, 1], [0, 0]]);
  });
  const recover = await pendingTurn(net, client, indirect, "first");
  if (!indirect) {
    prefer(true);
    a.emit(2, Buffer.from("stale"));
  }
  await net.disconnectG2();
  prefer(false);
  a.emit(3, Buffer.from("retired"));
  await recover();
  await until(() => client.failed.mock.calls.length > 0, "subscription interruption");
  expect(phone.output).toHaveBeenCalledTimes(1);
  expect(bindings()).toEqual(Array(5).fill([0, 0]));
  expect(trace.errors).toEqual([]);
});
