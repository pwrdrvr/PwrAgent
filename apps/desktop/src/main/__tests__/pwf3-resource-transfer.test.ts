import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { Session } from "@pwragent/federation/pwf3-transport/session";
import { Pwf3CoreFeature, WireErrorCode as E } from "@pwragent/shared/contracts/pwf3";
import { bindApplication } from "../federation/pwf3-application";
import { ProductionPolicy } from "../federation/pwf3-production-policy";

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
  const carrier = policy.build({
    readSecretStorageState: () => ({ available: true, encrypted: true, backend: "file-key" }),
    getOrCreateFederationIdentityKeyPair: async () => ({
      privateKeyPem: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      publicKeyPem: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
    }),
  }, local, originRoot, [], pin => pin)!;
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
  return { app, carrier, identity: await carrier.keys.loadOrCreate(), grants, inbox };
}
type Endpoint = Awaited<ReturnType<typeof endpoint>>;

async function connect(a: Endpoint, b: Endpoint, scopes = 768n, version = 2, resume = true) {
  const port = (peer: () => Session) => ({
    close() {}, pause() {}, resume() {},
    write(bytes: Buffer, done: () => void) { queueMicrotask(() => { peer().receive(bytes); done(); }); },
  });
  const ready = Promise.withResolvers<void>();
  const options = { scopes, receiveScopes: 0n, profiles: new Map([[2, version]]),
    features: Pwf3CoreFeature.CORE_NATIVE | (resume ? Pwf3CoreFeature.CORE_BULK_RESUME : 0n) };
  const pin = { ...a.identity, scopes };
  const server: Session = new Session(port(() => client), { ...b.carrier, ...options, identity: b.identity, pins: () => [pin] });
  const client: Session = new Session(port(() => server), {
    ...a.carrier, ...options, identity: a.identity, pins: () => [{ ...b.identity, scopes }],
    ready(session) { a.carrier.adaptClient!(session, { onEnvelope() {} }); ready.resolve(); },
  }, { ...b.identity, scopes });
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
  expect(() => prompt()).toThrow();
  await resources.commit(ref);
  expect(() => prompt({ ...target.thread, threadId: "foreign" })).toThrow();
  expect(() => prompt(target.thread, "foreign")).toThrow();
  expect(prompt().text).toContain(Buffer.from(ref.digest).toString("hex"));
  pin.scopes = 256n;
  server.refresh();
  expect(() => prompt()).toThrow();
});
