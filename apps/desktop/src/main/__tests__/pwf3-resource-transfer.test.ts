import { createHash, generateKeyPairSync, Hash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3CoreFeature, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { bindApplication } from "../federation/pwf3-application";
import { gatewayPin, ProductionPolicy, trustedPeerPin } from "../federation/pwf3-production-policy";

const hash = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const data = Buffer.from("deadbeef", "hex");
const target = { kind: "thread" as const, thread: { threadId: "t", backend: "codex" } };
function metadata(bytes = data) {
  return { direction: "upload" as const, digest: hash(bytes), length: BigInt(bytes.length), name: "../evidence.bin",
    mediaType: "application/octet-stream", requestedLifetime: 600000n, purpose: "threadFile" as const, target };
}

async function endpoint(local: string, next: string) {
  const originRoot = mkdtempSync(join(tmpdir(), "pwf3-resource-"));
  const inbox = join(originRoot, "state", "thread-inbox");
  const policy = new ProductionPolicy();
  const keys = generateKeyPairSync("ed25519");
  const pem = keys.publicKey.export({ type: "spki", format: "pem" }).toString();
  const trusted = new Map<string, ReturnType<typeof gatewayPin>>();
  const carrier = policy.build({
    readSecretStorageState: () => ({ available: true, encrypted: true, backend: "file-key" }),
    getOrCreateFederationIdentityKeyPair: async () => ({
      privateKeyPem: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      publicKeyPem: pem,
    }),
  }, local, originRoot, [], pin => pin, () => trusted)!;
  const grants = ["turn_input_blobs", "file_pull", "gateway_relay"];
  const app = bindApplication(policy, carrier, {
    originRoot, full: () => true, capabilities: () => grants, directory: () => [],
    resourceCheckoutProtocol: () => undefined, connected() {}, disconnected() {},
    callbacks: () => ({ onEnvelope() {} }),
    permissions: () => ({ filePull: true }),
    resources: { inbox, download: async () => ({ name: "a.bin", mediaType: "application/octet-stream", bytes: data }) },
    routing: { local, next: () => next, source: () => grants, revoked: () => false },
  } as unknown as Parameters<typeof bindApplication>[2]);
  onTestFinished(() => { app.dispose(); rmSync(originRoot, { recursive: true, force: true }); });
  return { app, carrier, pem, trusted, identity: await carrier.keys.loadOrCreate(), grants, inbox };
}
type Endpoint = Awaited<ReturnType<typeof endpoint>>;

async function connect(a: Endpoint, b: Endpoint, scopes: bigint | "production" = 768n, version = 2, resume = true) {
  const port = (peer: () => Session) => ({
    close() {}, pause() {}, resume() {},
    write(bytes: Buffer, done: () => void) { queueMicrotask(() => { peer().receive(bytes); done(); }); },
  });
  const ready = Promise.withResolvers<void>();
  const options = scopes === "production" ? {} : { scopes, receiveScopes: 0n, profiles: new Map([[2, version]]),
    features: Pwf3CoreFeature.CORE_NATIVE | (resume ? Pwf3CoreFeature.CORE_BULK_RESUME : 0n) };
  const pin = scopes === "production" ? b.trusted.get(a.identity.id)! : { ...a.identity, scopes };
  const remote = scopes === "production" ? gatewayPin(b.identity.id, b.pem) : { ...b.identity, scopes };
  if (scopes === "production") a.trusted.set(remote.id, remote);
  const server: Session = new Session(port(() => client), { ...b.carrier, ...options, identity: b.identity,
    pins: scopes === "production" ? b.carrier.pins : () => [pin] });
  const client: Session = new Session(port(() => server), {
    ...a.carrier, ...options, identity: a.identity, pins: scopes === "production" ? a.carrier.pins : () => [remote],
    ready(session) { a.carrier.adaptClient!(session, { onEnvelope() {} }); ready.resolve(); },
  }, remote);
  await ready.promise;
  return { server, client, pin };
}

async function topology(hops: number, scopes = 768n, version = 2, resume = true) {
  const owner = await endpoint("owner", "");
  const viewer = await endpoint("viewer", hops === 1 ? "owner" : "hop1");
  const links = [];
  let from = viewer;
  for (let i = 1; i <= hops; i++) {
    const to = i === hops ? owner : await endpoint("hop" + i, i + 1 === hops ? "owner" : "hop" + (i + 1));
    const link = i === hops ? await connect(from, to, scopes, version, resume) : await connect(from, to);
    links.push({ ...link, sent: vi.spyOn(link.client, "sendStream") });
    from = to;
  }
  return { owner, viewer, links, resources: viewer.app.resources };
}

it.each([1, 3])("publishes once after a raw barrier over %i hop(s)", async hops => {
  const { resources, links, owner } = await topology(hops);
  const { ref } = await resources.prepare("owner", metadata());
  await expect(resources.commit(ref)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  await resources.upload(ref, data);
  for (const { sent } of links) {
    expect(sent.mock.calls.map(([frame]) => [frame.lane, frame.frameType, Buffer.from(frame.payload).toString("hex")]))
      .toEqual([[5, 2, "0000000000000000deadbeef"], [5, 4, ""]]);
  }
  expect(await resources.status(ref)).toEqual({ state: "transferring", verifiedOffset: 4n });
  expect(await Promise.all([resources.commit(ref), resources.commit(ref)])).toEqual([ref, ref]);
  expect(await resources.abort(ref)).toEqual({ state: "committed", verifiedOffset: 4n });
  expect(await resources.commit(ref)).toEqual(ref);
  const dirs = readdirSync(owner.inbox);
  expect(dirs).toHaveLength(1);
  expect(readFileSync(join(owner.inbox, dirs[0], "evidence.bin"))).toEqual(data);
  await expect(resources.status({ ...ref, name: "changed" })).rejects.toBeDefined();
});

it.each([1, 3])("downloads authorized bytes with only read granted on the final link (%i)", async hops => {
  const { resources } = await topology(hops, 256n);
  const { ref } = await resources.prepare("owner", { direction: "download", purpose: "filePull", target, selector: { path: "/a.bin" } });
  expect(await resources.download(ref, data.subarray(0, 2))).toEqual(data);
  expect(await resources.commit(ref)).toEqual(ref);
});

it.each([1, 3])("resumes an interrupted upload only after prefix verification (%i)", async hops => {
  const { resources, links } = await topology(hops);
  const bytes = Buffer.alloc(300000, 42);
  const { ref } = await resources.prepare("owner", metadata(bytes));
  const { sent } = links[0];
  const original = Session.prototype.sendStream;
  sent.mockImplementationOnce(original).mockRejectedValueOnce(new Error("write failed"));
  await expect(resources.upload(ref, bytes)).rejects.toThrow();
  const status = await resources.status(ref);
  const start = Number(status.verifiedOffset);
  expect(start).toBeGreaterThan(0);
  expect(start).toBeLessThan(bytes.length);
  const wrong = Buffer.from(bytes);
  wrong[0]++;
  await expect(resources.upload(ref, wrong, start)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  await resources.upload(ref, bytes, start);
  expect(Buffer.from(sent.mock.calls.at(-2)![0].payload).readBigUInt64BE()).toBe(status.verifiedOffset);
  expect(await resources.commit(ref)).toEqual(ref);
});

it("rejects resume on a link without CORE_BULK_RESUME", async () => {
  const { resources } = await topology(3, 768n, 2, false);
  const { ref } = await resources.prepare("owner", { direction: "download", purpose: "filePull", target, selector: { path: "/a" } });
  await expect(resources.download(ref, data.subarray(0, 1))).rejects.toMatchObject({ code: E.ERR_PROFILE_UNSUPPORTED });
});

it.each([[1, 256n, 2, E.ERR_SCOPE_DENIED], [3, 256n, 2, E.ERR_SCOPE_DENIED],
  [1, 768n, 1, E.ERR_PROFILE_UNSUPPORTED], [3, 768n, 1, E.ERR_PROFILE_UNSUPPORTED]] as const)(
  "requires write and v2 on every link (%i, %s, %i)", async (hops, scopes, version, code) => {
    const { resources } = await topology(hops, scopes, version);
    await expect(resources.prepare("owner", metadata())).rejects.toMatchObject({ code });
  });

it("does not report barrier success until the downstream write completes", async () => {
  const { resources, links } = await topology(3);
  const { ref } = await resources.prepare("owner", metadata());
  const blocked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sent = links.at(-1)!.sent;
  const original = Session.prototype.sendStream;
  sent.mockImplementation(async frame => {
    if (frame.frameType === 4) {
      blocked.resolve();
      await release.promise;
    }
    await original.call(links.at(-1)!.client, frame);
  });
  const done = vi.fn();
  const transfer = resources.upload(ref, data).then(done);
  await blocked.promise;
  await expect(resources.commit(ref)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  expect(done).not.toHaveBeenCalled();
  release.resolve();
  await transfer;
  await resources.commit(ref);
});

it("fails closed on corruption, invalid purpose and lost grant without publishing", async () => {
  const { resources, links } = await topology(3);
  await expect(resources.prepare("owner", { ...metadata(), purpose: undefined } as never)).rejects.toBeDefined();
  const { ref } = await resources.prepare("owner", metadata());
  await expect(resources.upload(ref, Buffer.alloc(4))).rejects.toThrow();
  await expect(resources.commit(ref)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  await resources.upload(ref, data);
  const { server, pin } = links[1];
  pin.scopes = 256n;
  server.refresh();
  await expect(resources.commit(ref)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

it("binds final use to caller, target, purpose and the live grant", async () => {
  const { resources, owner, links } = await topology(1);
  const { server, pin } = links[0];
  const { ref } = await resources.prepare("owner", metadata());
  const prompt = (thread = target.thread, caller = "viewer") =>
    owner.app.resources.threadPrompt(server, caller, thread, [ref], "Review");
  await resources.upload(ref, data);
  await expect(prompt()).rejects.toThrow();
  await resources.commit(ref);
  await expect(prompt({ ...target.thread, threadId: "foreign" })).rejects.toThrow();
  await expect(prompt(target.thread, "foreign")).rejects.toThrow();
  expect((await prompt()).text).toContain(Buffer.from(ref.digest).toString("hex"));
  await expect(prompt()).rejects.toThrow();
  pin.scopes = 256n;
  server.refresh();
  await expect(prompt()).rejects.toThrow();
});

it("publishes no receipt over the shared inbox budget, and retries without retransmission", async () => {
  const { owner, resources } = await topology(1);
  const { ref } = await resources.prepare("owner", metadata());
  await resources.upload(ref, data);
  const reservation = join(owner.inbox, "in-0000000000000000-1073741824");
  mkdirSync(reservation, { recursive: true });
  await expect(resources.commit(ref)).rejects.toMatchObject({ code: E.ERR_STORAGE_IO });
  expect((await resources.status(ref)).state).toBe("transferring");
  expect(readdirSync(owner.inbox)).toHaveLength(1);
  rmSync(reservation, { recursive: true });
  await resources.commit(ref);
  expect(readdirSync(owner.inbox)).toHaveLength(1);
});

it("checks the on-disk digest before using a committed file", async () => {
  const { owner, resources, links } = await topology(1);
  const { ref } = await resources.prepare("owner", metadata());
  await resources.upload(ref, data);
  await resources.commit(ref);
  writeFileSync(join(owner.inbox, readdirSync(owner.inbox)[0], "evidence.bin"), Buffer.alloc(4));
  await expect(owner.app.resources.threadPrompt(links[0].server, "viewer", target.thread, [ref], "Review"))
    .rejects.toMatchObject({ code: E.ERR_CONFLICT });
});

it("does not select the inbox from the media type or file name", async () => {
  const { resources, owner } = await topology(1);
  const { ref } = await resources.prepare("owner", { ...metadata(), purpose: "turnInput",
    mediaType: "application/vnd.pwragent.thread-file", name: "thread-file:foo" });
  await resources.upload(ref, data);
  await resources.commit(ref);
  expect(existsSync(owner.inbox)).toBe(false);
});

it("only accepts contiguous offsets, even on the first chunk", async () => {
  const { resources, links } = await topology(3);
  const { ref } = await resources.prepare("owner", metadata());
  const { sent, client } = links[0];
  sent.mockImplementationOnce(frame => {
    const payload = Buffer.from(frame.payload);
    payload.writeBigUInt64BE(1n);
    return Session.prototype.sendStream.call(client, { ...frame, payload });
  });
  await expect(resources.upload(ref, data)).rejects.toThrow();
  expect((await resources.status(ref)).verifiedOffset).toBe(0n);
  await expect(resources.commit(ref)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
});

it("models terminal states as absorbing across all three-operation commit and abort histories", async () => {
  const { resources, owner } = await topology(1);
  const empty = Buffer.alloc(0);
  for (let history = 0; history < 8; history++) {
    const { ref } = await resources.prepare("owner", metadata(empty));
    await resources.upload(ref, empty);
    const state = history & 1 ? "committed" : "aborted";
    for (let i = 0; i < 3; i++) {
      if (!(history & (1 << i))) expect((await resources.abort(ref)).state).toBe(state);
      else if (state === "committed") expect(await resources.commit(ref)).toEqual(ref);
      else await expect(resources.commit(ref)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
      expect((await resources.status(ref)).state).toBe(state);
    }
  }
  expect(readdirSync(owner.inbox)).toHaveLength(4);
});

it("limits incomplete transfers per authenticated source and releases the slot on abort", async () => {
  const { resources } = await topology(1);
  const refs = await Promise.all(Array.from({ length: 8 }, () => resources.prepare("owner", metadata())));
  await expect(resources.prepare("owner", metadata())).rejects.toMatchObject({ code: E.ERR_OVERLOADED_BUSY });
  await resources.abort(refs[0].ref);
  expect((await resources.prepare("owner", metadata())).status.state).toBe("prepared");
});

it("rejects a new stream when the owner loses the origin capability", async () => {
  const { resources, links, owner } = await topology(3);
  const { ref } = await resources.prepare("owner", metadata());
  owner.grants.splice(owner.grants.indexOf("turn_input_blobs"), 1);
  await expect(resources.upload(ref, data)).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
  expect(links.every(link => link.sent.mock.calls.length === 0)).toBe(true);
});

it("reports expiry without allowing publication or re-open", async () => {
  const { resources } = await topology(1);
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  try {
    const { ref } = await resources.prepare("owner", { ...metadata(), requestedLifetime: 50n });
    await resources.upload(ref, data);
    vi.advanceTimersByTime(51);
    expect((await resources.status(ref)).state).toBe("expired");
    await expect(resources.commit(ref)).rejects.toMatchObject({ code: E.ERR_RESOURCE_NOT_FOUND });
    await expect(resources.upload(ref, data)).rejects.toBeDefined();
  } finally {
    vi.useRealTimers();
  }
});

it("reports a downstream disconnect while a relay awaits the commit receipt", async () => {
  const { resources, links } = await topology(2);
  const { ref } = await resources.prepare("owner", metadata());
  await resources.upload(ref, data);
  const { client, server } = links[1];
  vi.spyOn(server, "send").mockImplementationOnce(() => client.close());
  await expect(resources.commit(ref)).rejects.toMatchObject({ code: E.ERR_PEER_DISCONNECTED });
  expect(links[0].client.signal.aborted).toBe(false);
});

it("requires an explicit native management grant on a full pin for reviewed starts", () => {
  const pem = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
  for (const role of ["full", "contained"] as const) for (const approved of [false, true]) {
    const pin = trustedPeerPin("peer", pem, role, ["thread_todos", "turn_control"], {
      filePull: false, filePush: false, remoteShells: false,
    }, approved);
    expect(pin.scopes & 8n).toBe(role === "full" && approved ? 8n : 0n);
  }
  expect(gatewayPin("gateway", pem).scopes & 8n).toBe(0n);
});

it("only grants blob reads to full, file-pull capable peers when receiver policy permits", () => {
  const pem = generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString();
  for (const role of ["full", "contained"] as const) for (const capable of [true, false]) for (const filePull of [true, false]) {
    const pin = trustedPeerPin("peer", pem, role, capable ? ["file_pull"] : [], {
      filePull, filePush: false, remoteShells: false,
    });
    expect(pin.scopes & 768n).toBe(role === "full" && capable && filePull ? 256n : 0n);
  }
});

it.each([1, 2])("downloads using production policy and loses read access on renewal (%i hops)", async hops => {
  const viewer = await endpoint("viewer", hops === 1 ? "owner" : "hop");
  const owner = await endpoint("owner", "");
  const peer = hops === 1 ? viewer : await endpoint("hop", "owner");
  const trust = (source: Endpoint, filePull: boolean) => trustedPeerPin(source.identity.id, source.pem, "full",
    ["file_pull", "thread_detail"], { filePull, filePush: false, remoteShells: false });
  if (peer !== viewer) {
    peer.trusted.set("viewer", trust(viewer, true));
    await connect(viewer, peer, "production");
  }
  owner.trusted.set(peer.identity.id, trust(peer, true));
  const { client, server } = await connect(peer, owner, "production");
  const resources = viewer.app.resources;
  expect(client.peerReceiveScopes & 768n).toBe(256n);
  const prepare = (purpose: "filePull" | "preview") => resources.prepare("owner", {
    direction: "download", purpose, target, selector: { path: "/a.bin" },
  });
  for (const purpose of ["filePull", "preview"] as const) {
    const { ref } = await prepare(purpose);
    expect(await resources.download(ref)).toEqual(data);
    expect(await resources.commit(ref)).toEqual(ref);
  }
  owner.trusted.set(peer.identity.id, trust(peer, false));
  server.refresh();
  await new Promise(resolve => setImmediate(resolve));
  expect(client.peerReceiveScopes & 256n).toBe(0n);
  await expect(prepare("filePull")).rejects.toMatchObject({ code: E.ERR_SCOPE_DENIED });
});

// A rejected proof must not reset progress or rescan the owner's staged bytes.
// The sender still hashes its potentially mutable input on every attempt.
it("checks repeated bad resume proofs without rehashing the staged prefix", async () => {
  const { resources, links } = await topology(1);
  const prefix = 256 * 1024 - 24;
  const bytes = Buffer.alloc(prefix + 1, 42);
  const { ref } = await resources.prepare("owner", metadata(bytes));
  const { client, sent } = links[0];
  sent.mockImplementation(frame => {
    if (frame.frameType === 2 && Buffer.from(frame.payload).readBigUInt64BE() === BigInt(prefix)) {
      return Promise.reject(new Error("interrupted"));
    }
    return Session.prototype.sendStream.call(client, frame);
  });
  await expect(resources.upload(ref, bytes)).rejects.toThrow();
  sent.mockRestore();
  expect((await resources.status(ref)).verifiedOffset).toBe(BigInt(prefix));
  bytes[0]++;
  const updates = vi.spyOn(Hash.prototype, "update");
  try {
    for (let i = 0; i < 2; i++) {
      await expect(resources.upload(ref, bytes, prefix)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
    }
    const scans = updates.mock.calls.filter(([input]) => Buffer.isBuffer(input) && input.length === prefix);
    expect(scans).toHaveLength(2);
    for (const [input] of scans) expect(Buffer.isBuffer(input) && input.buffer === bytes.buffer).toBe(true);
  } finally {
    updates.mockRestore();
  }
  bytes[0]--;
  await resources.upload(ref, bytes, prefix);
  expect(await resources.commit(ref)).toEqual(ref);
});

it("forgets overwritten SHA-256 checkpoints when an interrupted upload rewinds", async () => {
  const { resources, links } = await topology(1);
  const block = 256 * 1024;
  const bytes = Buffer.alloc(2 * block + 1, 42);
  const { ref } = await resources.prepare("owner", metadata(bytes));
  const { client, sent } = links[0];
  sent.mockImplementation(frame => frame.frameType === 4 ? Promise.reject(new Error("lost barrier"))
    : Session.prototype.sendStream.call(client, frame));
  const damaged = Buffer.from(bytes);
  damaged[block + 1]++;
  await expect(resources.upload(ref, damaged)).rejects.toThrow();
  await expect(resources.upload(ref, bytes, block)).rejects.toThrow();
  sent.mockRestore();
  await expect(resources.upload(ref, damaged, 2 * block)).rejects.toMatchObject({ code: E.ERR_CONFLICT });
  await resources.upload(ref, bytes, 2 * block);
  expect(await resources.commit(ref)).toEqual(ref);
});
