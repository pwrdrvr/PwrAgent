import { createPublicKey, generateKeyPairSync, sign } from "node:crypto";
import { expect, it, onTestFinished } from "vitest";
import { Session, type Options } from "@pwragent/federation/pwf3-transport/session";
import type { FederationProtocolEnvelope } from "@pwragent/shared/contracts/federation";
import { PWF3_THREADS_CORE, Pwf3GrantScope } from "@pwragent/shared/contracts/pwf3";
import { FederationRouter } from "../federation/federation-router";
import { EnvelopeLink } from "../federation/pwf3-envelope";

const read = Pwf3GrantScope.SCOPE_NAV_READ;
const write = read | Pwf3GrantScope.SCOPE_BLOB_WRITE;
const transferId = "thread-file:example";

function attachments(sourceInstanceId: string, targetInstanceId: string) {
  const base = { id: "turn", sourceInstanceId, targetInstanceId, protocolVersion: 1, createdAt: 1 } as const;
  const turn = { ...base, kind: "request", method: "backend.startTurn",
    params: { input: [{ type: "federationBlob", transferId }] } } as const;
  const blob = { ...base, kind: "blob_chunk", transferId, chunkIndex: 0, chunkCount: 1, totalSize: 1,
    name: "a", sha256: "a".repeat(64), inputType: "localFile", data: Buffer.of(97) } as const;
  return { turn, blob };
}

function identity(id: string) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const key = createPublicKey(privateKey).export({ type: "spki", format: "der" }).subarray(-32);
  return { id, key, scopes: write, sign: (data: Uint8Array) => sign(null, data, privateKey) };
}

// Negotiate both grants over in-memory ports. Keep the two endpoints independent
// so the oracle never needs the transport's notion of an initiator.
async function pair(dialerReceives: bigint, listenerReceives: bigint) {
  const dialer = identity("dialer");
  const listener = identity("listener");
  function endpoint(local: typeof dialer, peer: typeof dialer, receiveScopes: bigint, remote: () => Session) {
    const ready = Promise.withResolvers<void>();
    const received: FederationProtocolEnvelope[] = [];
    let link: EnvelopeLink;
    const options: Options = {
      identity: local, pins: () => [peer], features: 259n, scopes: local === listener ? receiveScopes : write,
      receiveScopes, profiles: new Map([[1, 1], [PWF3_THREADS_CORE, 2]]), now: () => 1000,
      ready(session) {
        link = new EnvelopeLink(session, ["turn_input_blobs"], { onEnvelope: item => { received.push(item); } });
        link.client.startReceiving();
        ready.resolve();
      },
      async handle(frame, signal) { await link.handle(frame, signal); },
    };
    const session = new Session({
      pause() {}, resume() {}, close() {},
      write(bytes, done) {
        queueMicrotask(() => {
          remote().receive(bytes);
          done();
        });
      },
    }, options, local === dialer ? peer : undefined);
    onTestFinished(() => session.close());
    return { session, ready: ready.promise, received, get connection() { return link.client; } };
  }
  const server = endpoint(listener, dialer, listenerReceives, (): Session => client.session);
  const client = endpoint(dialer, listener, dialerReceives, () => server.session);
  await Promise.all([client.ready, server.ready]);
  return { client, server };
}

it.each([
  ["dialer", write, read],
  ["dialer", read, write],
  ["listener", write, read],
  ["listener", read, write],
] as const)("%s accepts only its local grant %s and sends only on its peer grant %s", async (role, local, peer) => {
  const dialing = role === "dialer";
  const { client, server } = await pair(dialing ? local : peer, dialing ? peer : local);
  const [here, there] = dialing ? [client, server] : [server, client];
  const peerId = here.session.peer!;
  const router = new FederationRouter({ localInstanceId: role });
  const sent: FederationProtocolEnvelope[] = [];
  const handled: FederationProtocolEnvelope[] = [];
  router.registerConnection({
    ...here.connection, wireVersion: 3, peerId,
    sendEnvelope: item => { sent.push(item); },
    sendEnvelopeWithBackpressure: async item => { sent.push(item); },
  });
  router.registerBlobChunkHandler(item => { handled.push(item); });
  router.registerHandler("backend.startTurn", item => { handled.push(item); });
  const { turn, blob } = attachments(peerId, role);
  const plain = { ...turn, params: { input: [{ type: "text", text: "hello" }] } };
  for (const envelope of [blob, turn, plain]) {
    const result = await router.routeEnvelope({ sourcePeerId: peerId, envelope });
    expect(result.status).toBe(local === write || envelope === plain ? "handled" : "rejected");
  }
  expect(handled).toEqual(local === write ? [blob, turn, plain] : [plain]);
  sent.length = 0;
  const outbound = { sourceInstanceId: role, targetInstanceId: peerId };
  const reference = { ...turn, ...outbound };
  const chunk = { ...blob, ...outbound };
  if (peer === write) {
    expect(router.sendToPeer(peerId, reference)).toBe(true);
    await expect(router.sendToPeerWithBackpressure(peerId, chunk)).resolves.toBe(true);
    await here.connection.sendEnvelopeWithBackpressure!(reference);
  } else {
    expect(() => router.sendToPeer(peerId, reference)).toThrow(/PWF3/);
    await expect(router.sendToPeerWithBackpressure(peerId, chunk)).rejects.toThrow(/PWF3/);
    await expect(here.connection.sendEnvelopeWithBackpressure!(reference)).rejects.toThrow(/blob write/);
  }
  expect(sent).toEqual(peer === write ? [reference, chunk] : []);
  const ordinary = { ...plain, ...outbound };
  await here.connection.sendEnvelopeWithBackpressure!(ordinary);
  expect(there.received).toEqual(peer === write ? [reference, ordinary] : [ordinary]);
  here.session.close();
  expect(router.getConnection(peerId)!.pwf3ThreadFiles!.canReceive()).toBe(false);
  expect(() => router.sendToPeer(peerId, reference)).toThrow(/PWF3/);
});

it.each([
  [write, write, "relayed"],
  [write, read, "rejected"],
  [read, write, "rejected"],
  [read, read, "rejected"],
] as const)("relay checks its receive grant %s and the next receiver's grant %s", async (incoming, outgoing, status) => {
  const source = await pair(incoming, incoming === write ? read : write);
  const target = await pair(outgoing, outgoing === write ? read : write);
  const router = new FederationRouter({ localInstanceId: "gateway" });
  const sent: FederationProtocolEnvelope[] = [];
  const capabilities = ["gateway_relay", "turn_input_blobs"] as const;
  router.registerConnection({
    peerId: "source", wireVersion: 3, capabilities, pwf3ThreadFiles: source.client.connection.pwf3ThreadFiles,
    sendEnvelope() {},
  });
  router.registerConnection({
    peerId: "target", wireVersion: 3, capabilities, pwf3ThreadFiles: target.server.connection.pwf3ThreadFiles,
    streamBarrier: true, sendEnvelope: item => { sent.push(item); },
  });
  const { turn, blob } = attachments("source", "target");
  for (const envelope of [blob, turn]) {
    const result = await router.routeEnvelope({
      sourcePeerId: "source", envelope, forwardBlob: async (_hop, item) => { sent.push(item); },
    });
    expect(result.status).toBe(status);
  }
  expect(sent).toEqual(status === "relayed" ? [blob, turn].map(item => ({ ...item, hopCount: 1 })) : []);
});

it("requires live THREADS_CORE v2 and turn input support even when another capability grants blob write", () => {
  for (const supported of [false, true]) {
    for (const version of [undefined, 1, 2, 3]) {
      const session = {
        signal: new AbortController().signal, sessionBindingId: Buffer.alloc(32),
        profiles: version && new Map([[PWF3_THREADS_CORE, version]]),
        receiveScopes: write, peerReceiveScopes: write,
      };
      const link = new EnvelopeLink(session as unknown as Session,
        supported ? ["turn_input_blobs"] : ["messaging_files"], { onEnvelope() {} });
      const allowed = supported && version !== undefined && version >= 2;
      expect(link.client.pwf3ThreadFiles!.canReceive()).toBe(allowed);
      expect(link.client.pwf3ThreadFiles!.canSend()).toBe(allowed);
    }
  }
});

it("refuses thread files after disconnect and on legacy hops while forwarding ordinary requests", async () => {
  const router = new FederationRouter({ localInstanceId: "gateway" });
  const sent: FederationProtocolEnvelope[] = [];
  const capabilities = ["gateway_relay", "turn_input_blobs"] as const;
  const { turn } = attachments("source", "target");
  const route = { sourcePeerId: "source", envelope: turn };
  const denied = { status: "rejected", code: "capability_denied" };
  await expect(router.routeEnvelope(route)).resolves.toMatchObject(denied);
  const source = { peerId: "source", capabilities, sendEnvelope() {} };
  router.registerConnection(source);
  router.registerConnection({ peerId: "target", capabilities, sendEnvelope: item => { sent.push(item); } });
  await expect(router.routeEnvelope(route)).resolves.toMatchObject(denied);
  const plain = { ...turn, params: { input: [] } };
  await expect(router.routeEnvelope({ ...route, envelope: plain })).resolves.toMatchObject({ status: "relayed" });
  expect(sent).toEqual([{ ...plain, hopCount: 1 }]);

  // A same-version next hop must still supply its own live policy.
  router.registerConnection({ ...source, wireVersion: 3, pwf3ThreadFiles: { canReceive: () => true, canSend: () => false } });
  router.registerConnection({ peerId: "target", wireVersion: 3, capabilities, sendEnvelope: item => { sent.push(item); } });
  await expect(router.routeEnvelope(route)).resolves.toMatchObject(denied);
  expect(sent).toHaveLength(1);
});
